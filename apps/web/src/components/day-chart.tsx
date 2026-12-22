import { cn } from "cn";
import { useState } from "react";

export type DayUse = { day: string; jobs: number; about: string };

const STEPS = [1, 2, 2.5, 5, 10];

function roundTop(most: number): number {
  if (most <= 4) return 4;
  const size = 10 ** Math.floor(Math.log10(most));
  return Math.ceil(STEPS.find((step) => step * size >= most)! * size);
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export function DayChart({ days, unit }: { days: DayUse[]; unit: string }) {
  const [at, setAt] = useState<number | null>(null);
  const most = Math.max(...days.map((day) => day.jobs));
  const top = roundTop(most);
  const busiest = days.findIndex((day) => day.jobs === most);
  const shown = days[at ?? busiest]!;
  return (
    <div className="flex min-h-64 flex-1 flex-col gap-4 rounded-xl bg-background p-4 sm:p-5">
      <p className="min-h-[1.55em]">
        <span className="font-bold">{shown.day}</span> <span className="text-muted-foreground">{at === null ? `${shown.about}, busiest day` : shown.about}</span>
      </p>
      <div aria-hidden="true" className="grid flex-1 grid-cols-[auto_1fr] grid-rows-[1fr_auto] gap-x-3 gap-y-2 text-muted-foreground" onPointerLeave={() => setAt(null)}>
        <div className="flex flex-col justify-between text-right leading-none">
          <span>{compact.format(top)}</span>
          <span>{compact.format(top / 2)}</span>
          <span>0</span>
        </div>
        <div className="relative my-2 flex min-h-36 items-stretch">
          {["top-0", "top-1/2", "top-full"].map((line) => (
            <span key={line} className={cn("absolute inset-x-0 h-px bg-secondary", line)} />
          ))}
          {days.map((day, index) => (
            <div key={day.day} className="relative flex flex-1 items-end justify-center px-px" onPointerEnter={() => setAt(index)} onPointerDown={() => setAt(index)}>
              <span
                className={cn("w-full max-w-6 rounded-t-[4px] bg-signal transition-opacity", at !== null && at !== index && "opacity-45")}
                style={{ height: day.jobs === 0 ? 0 : `max(3px, ${(day.jobs / top) * 100}%)` }}
              />
            </div>
          ))}
        </div>
        <div className="col-start-2 flex justify-between gap-4">
          <span>{days[0]!.day.replace(/, \d{4}$/, "")}</span>
          <span className="text-right">Today</span>
        </div>
      </div>
      <div className="sr-only">
      <table>
        <caption>{unit} by day</caption>
        <tbody>
          {days.map((day) => (
            <tr key={day.day}>
              <th scope="row">{day.day}</th>
              <td>{day.about}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </div>
  );
}
