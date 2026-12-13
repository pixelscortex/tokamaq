use super::{
    database_filter::{FilterExpr, evaluate_filter, parse_filter, rank_bm25},
    database_operations::{field, text},
    *,
};

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct IndexQuery {
    name: String,
    eq: Vec<IndexEquality>,
    range: Vec<IndexRange>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct IndexEquality {
    field: String,
    value: Json,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct IndexRange {
    field: String,
    operator: RangeOperator,
    value: Json,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum RangeOperator {
    Gt,
    Gte,
    Lt,
    Lte,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchQuery {
    #[allow(dead_code)]
    name: String,
    search_field: String,
    query: String,
    #[serde(default)]
    eq: Vec<IndexEquality>,
}

pub(super) async fn query(
    tx: &mut Transaction,
    reads: &mut ReadSet,
    space: &DataSpace,
    payload: &Json,
) -> data::Result<Json> {
    let limit = limit(payload)?;
    let rows = execute_rows(tx, reads, space, payload, Some(limit)).await?;
    Ok(Json::Array(rows))
}

pub(super) async fn paginate(
    tx: &mut Transaction,
    reads: &mut ReadSet,
    space: &DataSpace,
    payload: &Json,
) -> data::Result<Json> {
    let num_items = field(payload, "numItems")?
        .as_u64()
        .filter(|n| *n > 0 && *n <= 10_000)
        .ok_or(data::Error::Invalid(
            "numItems must be a positive integer (max 10000)",
        ))? as usize;
    let offset = parse_cursor(field(payload, "cursor")?)?;
    let needed = offset.saturating_add(num_items).saturating_add(1);
    let rows = execute_rows(tx, reads, space, payload, Some(needed)).await?;
    let start = offset.min(rows.len());
    let end = (start + num_items).min(rows.len());
    let has_more = end < rows.len();
    let page = rows[start..end].to_vec();
    let continue_cursor = if has_more {
        format!("offset:{end}")
    } else {
        String::new()
    };
    Ok(json!({
        "page": page,
        "isDone": !has_more,
        "continueCursor": continue_cursor,
    }))
}

fn parse_cursor(value: &Json) -> data::Result<usize> {
    if value.is_null() {
        return Ok(0);
    }
    let raw = value
        .as_str()
        .ok_or(data::Error::Invalid("cursor must be a string or null"))?;
    if raw.is_empty() {
        return Ok(0);
    }
    raw.strip_prefix("offset:")
        .and_then(|num| num.parse::<usize>().ok())
        .ok_or(data::Error::Invalid("invalid pagination cursor"))
}

async fn execute_rows(
    tx: &mut Transaction,
    reads: &mut ReadSet,
    space: &DataSpace,
    payload: &Json,
    limit: Option<usize>,
) -> data::Result<Vec<Json>> {
    let table = space.table(&Table::new(text(payload, "table")?)?)?;
    let (clauses, record_dependency) = filters(payload, space)?;
    let filter_expr = payload
        .get("filter")
        .filter(|v| !v.is_null())
        .map(|v| parse_filter(v, space))
        .transpose()?;
    let order = match text(payload, "order")? {
        "asc" => Order::Asc,
        "desc" => Order::Desc,
        _ => return Err(data::Error::Invalid("order must be asc or desc")),
    };
    let take = limit.unwrap_or(usize::MAX);

    if let Some(search) = payload.get("search") {
        if !clauses.is_empty() || payload.get("index").is_some() {
            return Err(data::Error::Invalid(
                "search queries cannot be combined with where or withIndex",
            ));
        }
        return searched(tx, reads, space, &table, search, filter_expr.as_ref(), take).await;
    }

    if let Some(index) = payload.get("index") {
        if !clauses.is_empty() {
            return Err(data::Error::Invalid(
                "indexed queries require an empty where array",
            ));
        }
        return indexed(
            tx,
            reads,
            space,
            &table,
            index,
            order,
            filter_expr.as_ref(),
            take,
        )
        .await;
    }

    match (&filter_expr, record_dependency) {
        (None, Some(id)) => reads.record(id),
        (None, None) => reads.filter(table.clone(), clauses.clone()),
        (Some(_), _) => reads.table(table.clone()),
    }

    let rows = Box::pin(tx.query(&table).order(order).collect()).await?;
    let presented = rows
        .into_iter()
        .map(|doc| space.document(doc))
        .collect::<data::Result<Vec<_>>>()?;

    Ok(presented
        .into_iter()
        .filter(|doc| {
            clauses.iter().all(|(key, expected)| {
                doc.get(key)
                    .is_some_and(|actual| json_equal(actual, expected))
            }) && filter_expr
                .as_ref()
                .is_none_or(|expr| evaluate_filter(doc, expr))
        })
        .take(take)
        .collect())
}

type Clauses = Vec<(String, Json)>;

fn filters(payload: &Json, space: &DataSpace) -> data::Result<(Clauses, Option<data::Id>)> {
    let mut clauses = Vec::new();
    let mut record_dependency = None;

    for clause in field(payload, "where")?
        .as_array()
        .ok_or(data::Error::Invalid("where must be an array"))?
    {
        let name = text(clause, "field")?.to_owned();
        if name.is_empty() {
            return Err(data::Error::Invalid("filter field must be nonempty"));
        }
        let mut value = field(clause, "value")?.clone();
        if name == "_id"
            && let Some(raw) = value.as_str()
        {
            match space.id(raw) {
                Ok(id) => {
                    value = space.present_id(&id)?.into();
                    record_dependency = Some(id);
                }
                Err(data::Error::AccessDenied) => return Err(data::Error::AccessDenied),
                Err(_) => {}
            }
        }
        clauses.push((name, value));
    }
    Ok((clauses, record_dependency))
}

fn limit(payload: &Json) -> data::Result<usize> {
    let limit = field(payload, "limit")?;
    if limit.is_null() {
        return Ok(usize::MAX);
    }
    let count = limit
        .as_u64()
        .filter(|n| *n <= 9_007_199_254_740_991)
        .ok_or(data::Error::Invalid(
            "limit must be a nonnegative safe integer or null",
        ))?;
    Ok(usize::try_from(count).unwrap_or(usize::MAX))
}

#[allow(clippy::too_many_arguments)]
async fn indexed(
    tx: &mut Transaction,
    reads: &mut ReadSet,
    space: &DataSpace,
    table: &Table,
    index: &Json,
    order: Order,
    filter: Option<&FilterExpr>,
    limit: usize,
) -> data::Result<Vec<Json>> {
    let index: IndexQuery = serde_json::from_value(index.clone()).map_err(|_| {
        data::Error::Invalid("index must contain name, eq and range arrays with valid clauses")
    })?;
    reads.table(table.clone());

    let mut query = tx.query(table).with_index(&index.name).order(order);
    for clause in index.eq {
        query = query.eq(clause.field, clause.value);
    }
    for clause in index.range {
        query = match clause.operator {
            RangeOperator::Gt => query.gt(clause.field, clause.value),
            RangeOperator::Gte => query.gte(clause.field, clause.value),
            RangeOperator::Lt => query.lt(clause.field, clause.value),
            RangeOperator::Lte => query.lte(clause.field, clause.value),
        };
    }

    // Only push limit down to the KV range scan when there is no post-index filter.
    let rows = if filter.is_none() {
        Box::pin(query.limit(limit.min(u32::MAX as usize) as u32).collect()).await?
    } else {
        Box::pin(query.collect()).await?
    };

    let presented = rows
        .into_iter()
        .map(|doc| space.document(doc))
        .collect::<data::Result<Vec<_>>>()?;

    Ok(match filter {
        Some(expr) => presented
            .into_iter()
            .filter(|doc| evaluate_filter(doc, expr))
            .take(limit)
            .collect(),
        None => presented,
    })
}

async fn searched(
    tx: &mut Transaction,
    reads: &mut ReadSet,
    space: &DataSpace,
    table: &Table,
    search: &Json,
    filter: Option<&FilterExpr>,
    limit: usize,
) -> data::Result<Vec<Json>> {
    let search: SearchQuery = serde_json::from_value(search.clone())
        .map_err(|_| data::Error::Invalid("search must contain name, searchField, query and eq"))?;
    reads.table(table.clone());
    if limit == 0 {
        return Ok(Vec::new());
    }
    let rows = Box::pin(tx.query(table).collect()).await?;
    let candidates: Vec<Json> = rows
        .into_iter()
        .map(|doc| space.document(doc))
        .collect::<data::Result<Vec<_>>>()?
        .into_iter()
        .filter(|doc| {
            search.eq.iter().all(|clause| {
                doc.get(&clause.field)
                    .is_some_and(|actual| json_equal(actual, &clause.value))
            }) && filter.is_none_or(|expr| evaluate_filter(doc, expr))
        })
        .collect();
    let mut ranked = rank_bm25(candidates, &search.search_field, &search.query);
    ranked.truncate(limit);
    Ok(ranked)
}
