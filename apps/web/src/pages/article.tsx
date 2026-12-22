import { DocsLayout, type TocItem } from "@/components/docs";
import { Panel } from "@/components/kit";

export type ArticleProps = { path: string; title: string; intro?: string; points?: string[]; html: string; toc: TocItem[] };

export default function Article({ path, title, intro, points, html, toc }: ArticleProps) {
  return (
    <DocsLayout path={path} title={title} intro={intro} toc={toc}>
      {points ? (
        <Panel>
          <h2 className="text-lead font-bold">Summary</h2>
          <ul className="mt-3 flex list-disc flex-col gap-2 pl-5">
            {points.map((point) => (
              <li key={point}>{point}</li>
            ))}
          </ul>
        </Panel>
      ) : null}
      <div className="prose" dangerouslySetInnerHTML={{ __html: html }} />
    </DocsLayout>
  );
}
