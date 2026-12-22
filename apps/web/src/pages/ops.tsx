import { Brand } from "@/components/brand";
import { Nothing } from "@/components/kit";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export type OpsCell = string | { text: string; bad: boolean };
export type OpsProps = { title: string; intro: string; columns: string[]; rows: OpsCell[][]; empty: string };

export default function Ops({ title, intro, columns, rows, empty }: OpsProps) {
  return (
    <main className="wrap flex flex-col gap-8 py-8">
      <Brand />
      <div>
        <h1 className="text-title font-bold">{title}</h1>
        <p className="mt-3 max-w-[70ch] text-muted-foreground">{intro}</p>
      </div>
      {rows.length === 0 ? (
        <Nothing title={empty} />
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              {columns.map((column) => (
                <TableHead key={column}>{column}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row, index) => (
              <TableRow key={index}>
                {row.map((cell, at) => (
                  <TableCell key={columns[at]} label={at > 0 ? columns[at] : undefined} className={typeof cell === "object" && cell.bad ? "font-bold text-destructive" : undefined}>
                    {typeof cell === "object" ? cell.text : cell}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </main>
  );
}
