use crate::data::{self, DataSpace, json_equal};
use serde_json::Value as Json;
use std::cmp::Ordering;

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(super) enum FilterExpr {
    Field {
        field: String,
    },
    Literal {
        value: Json,
    },
    Eq {
        left: Box<FilterExpr>,
        right: Box<FilterExpr>,
    },
    Neq {
        left: Box<FilterExpr>,
        right: Box<FilterExpr>,
    },
    Lt {
        left: Box<FilterExpr>,
        right: Box<FilterExpr>,
    },
    Lte {
        left: Box<FilterExpr>,
        right: Box<FilterExpr>,
    },
    Gt {
        left: Box<FilterExpr>,
        right: Box<FilterExpr>,
    },
    Gte {
        left: Box<FilterExpr>,
        right: Box<FilterExpr>,
    },
    And {
        exprs: Vec<FilterExpr>,
    },
    Or {
        exprs: Vec<FilterExpr>,
    },
    Not {
        expr: Box<FilterExpr>,
    },
}

const MAX_FILTER_DEPTH: usize = 32;

pub(super) fn parse_filter(value: &Json, space: &DataSpace) -> data::Result<FilterExpr> {
    let mut expr: FilterExpr = serde_json::from_value(value.clone())
        .map_err(|_| data::Error::Invalid("filter must be a valid FilterExpr"))?;
    validate_and_normalize(&mut expr, space, 0)?;
    Ok(expr)
}

fn validate_and_normalize(
    expr: &mut FilterExpr,
    space: &DataSpace,
    depth: usize,
) -> data::Result<()> {
    if depth > MAX_FILTER_DEPTH {
        return Err(data::Error::Invalid("filter nesting exceeds limit"));
    }
    match expr {
        FilterExpr::Field { field } => {
            if field.is_empty() {
                return Err(data::Error::Invalid("filter field must be nonempty"));
            }
        }
        FilterExpr::Literal { .. } => {}
        FilterExpr::Eq { left, right } | FilterExpr::Neq { left, right } => {
            validate_and_normalize(left, space, depth + 1)?;
            validate_and_normalize(right, space, depth + 1)?;
            normalize_id_pair(left, right, space)?;
            normalize_id_pair(right, left, space)?;
        }
        FilterExpr::Lt { left, right }
        | FilterExpr::Lte { left, right }
        | FilterExpr::Gt { left, right }
        | FilterExpr::Gte { left, right } => {
            validate_and_normalize(left, space, depth + 1)?;
            validate_and_normalize(right, space, depth + 1)?;
        }
        FilterExpr::And { exprs } | FilterExpr::Or { exprs } => {
            for item in exprs {
                validate_and_normalize(item, space, depth + 1)?;
            }
        }
        FilterExpr::Not { expr: inner } => validate_and_normalize(inner, space, depth + 1)?,
    }
    Ok(())
}

fn normalize_id_pair(
    field_side: &FilterExpr,
    literal_side: &mut FilterExpr,
    space: &DataSpace,
) -> data::Result<()> {
    let FilterExpr::Field { field } = field_side else {
        return Ok(());
    };
    if field != "_id" {
        return Ok(());
    }
    let FilterExpr::Literal { value } = literal_side else {
        return Ok(());
    };
    let Some(raw) = value.as_str() else {
        return Ok(());
    };
    match space.id(raw) {
        Ok(id) => *value = space.present_id(&id)?.into(),
        Err(data::Error::AccessDenied) => return Err(data::Error::AccessDenied),
        Err(_) => {}
    }
    Ok(())
}

pub(super) fn evaluate_filter(doc: &Json, expr: &FilterExpr) -> bool {
    matches!(eval(doc, expr), Some(Json::Bool(true)))
}

fn eval(doc: &Json, expr: &FilterExpr) -> Option<Json> {
    match expr {
        FilterExpr::Field { field } => doc.get(field).cloned(),
        FilterExpr::Literal { value } => Some(value.clone()),
        FilterExpr::Eq { left, right } => Some(Json::Bool(opt_equal(
            eval(doc, left).as_ref(),
            eval(doc, right).as_ref(),
        ))),
        FilterExpr::Neq { left, right } => Some(Json::Bool(!opt_equal(
            eval(doc, left).as_ref(),
            eval(doc, right).as_ref(),
        ))),
        FilterExpr::Lt { left, right } => compare(doc, left, right, Ordering::is_lt),
        FilterExpr::Lte { left, right } => compare(doc, left, right, Ordering::is_le),
        FilterExpr::Gt { left, right } => compare(doc, left, right, Ordering::is_gt),
        FilterExpr::Gte { left, right } => compare(doc, left, right, Ordering::is_ge),
        FilterExpr::And { exprs } => {
            Some(Json::Bool(exprs.iter().all(|e| evaluate_filter(doc, e))))
        }
        FilterExpr::Or { exprs } => Some(Json::Bool(exprs.iter().any(|e| evaluate_filter(doc, e)))),
        FilterExpr::Not { expr } => Some(Json::Bool(!evaluate_filter(doc, expr))),
    }
}

fn opt_equal(left: Option<&Json>, right: Option<&Json>) -> bool {
    match (left, right) {
        (Some(a), Some(b)) => json_equal(a, b),
        (None, None) => true,
        _ => false,
    }
}

fn compare(
    doc: &Json,
    left: &FilterExpr,
    right: &FilterExpr,
    pred: fn(Ordering) -> bool,
) -> Option<Json> {
    let ord = compare_opt_json(eval(doc, left).as_ref(), eval(doc, right).as_ref());
    Some(Json::Bool(pred(ord)))
}

fn type_rank(value: Option<&Json>) -> u8 {
    match value {
        None => 0,
        Some(Json::Null) => 1,
        Some(Json::Number(_)) => 2,
        Some(Json::Bool(_)) => 3,
        Some(Json::String(_)) => 4,
        Some(Json::Array(_)) => 5,
        Some(Json::Object(_)) => 6,
    }
}

fn compare_opt_json(left: Option<&Json>, right: Option<&Json>) -> Ordering {
    let rank = type_rank(left).cmp(&type_rank(right));
    if rank != Ordering::Equal {
        return rank;
    }
    match (left, right) {
        (Some(Json::Number(a)), Some(Json::Number(b))) => a
            .as_f64()
            .zip(b.as_f64())
            .and_then(|(x, y)| x.partial_cmp(&y))
            .unwrap_or(Ordering::Equal),
        (Some(Json::Bool(a)), Some(Json::Bool(b))) => a.cmp(b),
        (Some(Json::String(a)), Some(Json::String(b))) => a.cmp(b),
        (Some(Json::Array(a)), Some(Json::Array(b))) => {
            for (x, y) in a.iter().zip(b.iter()) {
                let ord = compare_opt_json(Some(x), Some(y));
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            a.len().cmp(&b.len())
        }
        _ => Ordering::Equal,
    }
}

pub(super) fn tokenize(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase)
        .collect()
}

pub(super) fn rank_bm25(rows: Vec<Json>, search_field: &str, query_text: &str) -> Vec<Json> {
    let terms = tokenize(query_text);
    if terms.is_empty() {
        return Vec::new();
    }
    let tokenized: Vec<(Json, Vec<String>)> = rows
        .into_iter()
        .filter_map(|doc| {
            let tokens = tokenize(doc.get(search_field).and_then(Json::as_str)?);
            Some((doc, tokens))
        })
        .collect();
    if tokenized.is_empty() {
        return Vec::new();
    }
    let n = tokenized.len() as f64;
    let avg_dl = tokenized.iter().map(|(_, t)| t.len()).sum::<usize>() as f64 / n.max(1.0);
    let last_idx = terms.len() - 1;
    let doc_freqs: Vec<usize> = terms
        .iter()
        .enumerate()
        .map(|(i, term)| {
            tokenized
                .iter()
                .filter(|(_, tokens)| token_matches(tokens, term, i == last_idx))
                .count()
        })
        .collect();

    let mut scored: Vec<(f64, i64, Json)> = tokenized
        .into_iter()
        .filter_map(|(doc, tokens)| {
            let score = doc_bm25(&tokens, &terms, &doc_freqs, n, avg_dl);
            (score > 0.0).then(|| {
                let ts = doc.get("_creationTime").and_then(Json::as_i64).unwrap_or(0);
                (score, ts, doc)
            })
        })
        .collect();
    scored.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(Ordering::Equal)
            .then_with(|| b.1.cmp(&a.1))
    });
    scored.into_iter().map(|(_, _, doc)| doc).collect()
}

fn token_matches(tokens: &[String], term: &str, allow_prefix: bool) -> bool {
    tokens
        .iter()
        .any(|tok| tok == term || (allow_prefix && tok.starts_with(term)))
}

fn doc_bm25(tokens: &[String], terms: &[String], doc_freqs: &[usize], n: f64, avg_dl: f64) -> f64 {
    let k1 = 1.2_f64;
    let b = 0.75_f64;
    let dl = tokens.len() as f64;
    let last_idx = terms.len() - 1;
    let mut score = 0.0;
    for (i, term) in terms.iter().enumerate() {
        let allow_prefix = i == last_idx;
        let tf = tokens
            .iter()
            .filter(|tok| *tok == term || (allow_prefix && tok.starts_with(term)))
            .count() as f64;
        if tf == 0.0 {
            return 0.0;
        }
        let df = doc_freqs[i] as f64;
        let idf = ((n - df + 0.5) / (df + 0.5) + 1.0).ln();
        score += idf * (tf * (k1 + 1.0)) / (tf + k1 * (1.0 - b + b * dl / avg_dl.max(1.0)));
    }
    score
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn filter_expr_evaluates_comparisons_and_boolean_logic() {
        let space = DataSpace::plugin("chat").unwrap();
        let doc = json!({
            "_id": "chat/threads:abc",
            "_creationTime": 1000,
            "title": "Hello",
            "archived": false,
            "score": 15,
        });

        let expr = parse_filter(
            &json!({
                "kind": "and",
                "exprs": [
                    { "kind": "eq", "left": { "kind": "field", "field": "archived" }, "right": { "kind": "literal", "value": false } },
                    { "kind": "gte", "left": { "kind": "field", "field": "score" }, "right": { "kind": "literal", "value": 10 } },
                    { "kind": "neq", "left": { "kind": "field", "field": "title" }, "right": { "kind": "literal", "value": "Bye" } }
                ]
            }),
            &space,
        )
        .unwrap();
        assert!(evaluate_filter(&doc, &expr));

        let id_expr = parse_filter(
            &json!({
                "kind": "eq",
                "left": { "kind": "field", "field": "_id" },
                "right": { "kind": "literal", "value": "threads:abc" }
            }),
            &space,
        )
        .unwrap();
        assert!(evaluate_filter(&doc, &id_expr));

        let negated = parse_filter(&json!({ "kind": "not", "expr": { "kind": "eq", "left": { "kind": "field", "field": "archived" }, "right": { "kind": "literal", "value": true } } }), &space).unwrap();
        assert!(evaluate_filter(&doc, &negated));
    }

    #[test]
    fn bm25_ranks_more_relevant_matches_first_with_prefix_last_term() {
        let rows = vec![
            json!({ "_id": "chat/messages:1", "_creationTime": 100, "body": "deploying to fly staging" }),
            json!({ "_id": "chat/messages:2", "_creationTime": 200, "body": "staging database staging viewer" }),
            json!({ "_id": "chat/messages:3", "_creationTime": 300, "body": "unrelated note" }),
        ];
        let ranked = rank_bm25(rows, "body", "stag");
        assert_eq!(ranked.len(), 2);
        assert_eq!(ranked[0]["_id"], "chat/messages:2");
        assert_eq!(ranked[1]["_id"], "chat/messages:1");
    }
}
