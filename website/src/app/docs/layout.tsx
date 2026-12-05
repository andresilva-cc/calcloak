import { DocsNav } from '@/components/docs-nav';
import { DOCS_NAV } from '@/lib/doc-sources';

export default function DocsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto grid max-w-[1200px] gap-10 px-6 py-10 lg:grid-cols-[200px_minmax(0,1fr)] lg:py-14">
      <aside className="lg:sticky lg:top-24 lg:self-start">
        <DocsNav items={DOCS_NAV} />
      </aside>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
