import defaultMDXComponents from "fumadocs-ui/mdx";
import { DocsBody } from "fumadocs-ui/layouts/spacious/page";
import type { MDXComponents } from "mdx/types";

export default { ...defaultMDXComponents, wrapper: DocsBody } satisfies MDXComponents;
