import { navigate } from "astro:transitions/client";
import type { ReactNode } from "react";
import { useStaticSearch } from "fumadocs-core/search/client";
import { type SerializedPageTree, useFumadocsLoader } from "fumadocs-core/source/client";
import type { TOCItemType } from "fumadocs-core/toc";
import {
  SearchDialog,
  SearchDialogClose,
  SearchDialogContent,
  SearchDialogHeader,
  SearchDialogIcon,
  SearchDialogInput,
  SearchDialogList,
  SearchDialogOverlay,
} from "fumadocs-ui/components/dialog/search";
import type { SharedProps } from "fumadocs-ui/contexts/search";
import { DocsLayout } from "fumadocs-ui/layouts/spacious";
import { DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/layouts/spacious/page";
import { RootProvider } from "fumadocs-ui/provider/astro";

/** Where the docs live. The site has no landing page, so this is also home. */
const DOCS_HOME = "/docs";

export interface DocsProps {
  tree: SerializedPageTree;
  toc: TOCItemType[];
  title: string;
  description?: string;
  /** `Astro.url.pathname`. Marks the current page in the sidebar. */
  pathname?: string;
  /** `Astro.params`. */
  params?: Record<string, string | undefined>;
  /** The compiled MDX. Its prose styles come from the `wrapper` in `mdx.tsx`. */
  children?: ReactNode;
}

export default function Docs({ tree, toc, title, description, pathname, params, children }: DocsProps) {
  const data = useFumadocsLoader({ tree });

  return (
    <RootProvider
      pathname={pathname ?? DOCS_HOME}
      params={params}
      navigate={navigate}
      search={{ SearchDialog: StaticSearchDialog }}
    >
      <DocsLayout tree={data.tree} nav={{ title: <Brand />, url: DOCS_HOME }}>
        <DocsPage toc={toc} breadcrumb={{ includeSeparator: true }}>
          <DocsTitle className="tq-title">{title}</DocsTitle>
          <DocsDescription className="tq-lede">{description}</DocsDescription>
          {children}
        </DocsPage>
      </DocsLayout>
    </RootProvider>
  );
}

/** The mark and name in the top bar. Links to the docs home. */
function Brand() {
  return (
    <>
      <TokamaqMark className="size-5 shrink-0" />
      <span className="tq-brand-name">Tokamaq</span>
      <span className="tq-tag">Docs</span>
    </>
  );
}

/**
 * A tokamak seen from above: the vessel wall, the core, and one arc of plasma
 * in the brand colour.
 */
function TokamaqMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <circle cx="12" cy="12" r="9.5" stroke="currentColor" strokeWidth="1.75" opacity="0.28" />
      <path d="M12 2.5a9.5 9.5 0 0 1 9.5 9.5" stroke="var(--color-fd-primary)" strokeWidth="1.75" />
      <circle cx="12" cy="12" r="3.75" stroke="currentColor" strokeWidth="1.75" />
    </svg>
  );
}

/**
 * Search over the index Astro builds at `/api/search`. The index is downloaded
 * once and searched in the browser, so the site stays fully static.
 */
function StaticSearchDialog(props: SharedProps) {
  const search = useStaticSearch({ from: "/api/search" });

  return (
    <SearchDialog {...search} {...props}>
      <SearchDialogOverlay />
      <SearchDialogContent>
        <SearchDialogHeader>
          <SearchDialogIcon />
          <SearchDialogInput />
          <SearchDialogClose />
        </SearchDialogHeader>
        <SearchDialogList />
      </SearchDialogContent>
    </SearchDialog>
  );
}
