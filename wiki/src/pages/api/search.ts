import type { APIRoute } from "astro";
import { createFromSource } from "fumadocs-core/search/server";
import { source } from "@/lib/source";

const index = createFromSource(source, { language: "english" });
export const GET: APIRoute = () => index.staticGET();
