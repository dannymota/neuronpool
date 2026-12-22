import { Logo } from "@/components/brand";
import { CodeTabs } from "@/components/docs";
import { ShareControls } from "@/components/share-controls";
import { SiteLayout, type SiteUser } from "@/components/site";
import { Rack } from "@/components/rack";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export type AddComputerProps = { user: SiteUser; origin: string };

const STEPS = [
  { title: "Paste Command", text: "Installs NeuronPool, signs you in, connects." },
  { title: "Match Code", text: "Compare codes on the page that opens, then choose Add computer." },
  { title: "Pick Model", text: "Choose one sized to the computer. Share it with a pool, or keep it private." },
];

const COMMANDS = [
  { run: "neuronpool status", does: "Show status and models" },
  { run: "neuronpool pause", does: "Pause until resumed" },
  { run: "neuronpool resume", does: "Start answering again" },
  { run: 'neuronpool schedule add "mon-fri 22:00-08:00"', does: "Set sharing hours" },
  { run: "neuronpool away on", does: "Share only when unused" },
  { run: "neuronpool models", does: "List installed models" },
  { run: "neuronpool get gemma 3 12b", does: "Download a model" },
  { run: "neuronpool remove gemma 3 12b", does: "Remove a model" },
  { run: "neuronpool pool join CODE", does: "Add to a pool" },
  { run: "neuronpool doctor", does: "Diagnose problems" },
  { run: "neuronpool update", does: "Update NeuronPool" },
  { run: "neuronpool logout", does: "Sign this computer out" },
];

export const QUESTIONS = [
  { q: "What kind of computer do I need?", a: "A Mac with Apple chips, or a Windows or Linux computer. More memory runs bigger models: 8 GB is enough for a small one, and 24 GB handles models that write code well." },
  { q: "Will it slow my computer down?", a: "While it answers, it uses your GPU or chip. Pause it or set hours to keep it clear of your own work." },
  { q: "Can people see my files?", a: "No. NeuronPool receives requests and returns answers. Nobody gets access to your files or screen." },
  { q: "Can I remove it?", a: "Yes. Remove it on the Computers page and it stops at once. On the computer, run “neuronpool uninstall-service”, then delete the folder .neuronpool in your home folder (on Windows, neuronpool in AppData\\Local). It holds the app and its models." },
];

function System({ logo, children }: { logo: string; children: string }) {
  return (
    <>
      <Logo name={logo} mono className="size-5" />
      {children}
    </>
  );
}

export default function AddComputer({ user, origin }: AddComputerProps) {
  const unix = `curl -fsSL ${origin}/install.sh | sh`;
  return (
    <SiteLayout user={user} next="/cli">
      <section className="wrap pt-14 text-center md:pt-20">
        <h1 className="text-display font-bold">Add Computer</h1>
        <p className="mx-auto mt-5 max-w-2xl text-lead text-muted-foreground">One command adds it to your pool.</p>
      </section>
      <section aria-label="Install" className="wrap mt-12 max-md:w-full">
        <Rack tone="amber" className="px-3 py-12 sm:px-8 md:rounded-2xl md:py-20">
          <CodeTabs
            label="Your computer"
            className="mx-auto max-w-2xl bg-background shadow-window"
            tabs={[
              { id: "mac", label: <System logo="apple">Mac</System>, code: unix },
              { id: "windows", label: <System logo="windows">Windows</System>, code: `irm ${origin}/install.ps1 | iex` },
              { id: "linux", label: <System logo="linux">Linux</System>, code: unix },
            ]}
          />
        </Rack>
      </section>
      <section aria-label="Steps" className="wrap mt-12">
        <ol className="grid gap-8 md:grid-cols-3">
          {STEPS.map((step) => (
            <li key={step.title}>
              <h2 className="text-lead font-bold">{step.title}</h2>
              <p className="mt-2 text-muted-foreground">{step.text}</p>
            </li>
          ))}
        </ol>
      </section>
      <section className="wrap mt-24 grid items-center gap-8 md:mt-32 md:grid-cols-2 md:gap-16 lg:gap-28">
        <div>
          <h2 className="text-title font-bold">Sharing Schedule</h2>
          <div className="mt-4 flex max-w-[34rem] flex-col gap-3 text-lead text-muted-foreground">
            <p>Share at night, while idle, or whenever it is on. Pausing takes effect at once.</p>
          </div>
        </div>
        <Rack tone="rack" className="rounded-3xl px-4 py-12 sm:px-10 sm:py-16">
          <div className="rounded-2xl bg-background p-6 shadow-window sm:p-8">
            <ShareControls />
          </div>
        </Rack>
      </section>
      <section className="wrap mt-24 grid gap-10 md:mt-32 lg:grid-cols-[1fr_1.7fr] lg:gap-16">
        <h2 className="text-title font-bold">Commands</h2>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Command</TableHead>
              <TableHead>Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {COMMANDS.map((command) => (
              <TableRow key={command.run}>
                <TableCell className="font-bold whitespace-normal [overflow-wrap:anywhere] lg:whitespace-nowrap">{command.run}</TableCell>
                <TableCell label="Action" className="whitespace-normal">{command.does}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>
      <section className="wrap mt-24 grid gap-10 md:mt-32 lg:grid-cols-[1fr_1.7fr] lg:gap-16">
        <h2 className="text-title font-bold">Frequently Asked Questions</h2>
        <Accordion className="flex flex-col gap-2">
          {QUESTIONS.map((item, index) => (
            <AccordionItem key={item.q} value={String(index)}>
              <AccordionTrigger>{item.q}</AccordionTrigger>
              <AccordionContent className="max-w-[62ch] text-muted-foreground">{item.a}</AccordionContent>
            </AccordionItem>
          ))}
        </Accordion>
      </section>
      <section className="wrap my-24 flex flex-col items-center gap-6 text-center md:my-32">
        <h2 className="text-title font-bold">All Computers, One Page</h2>
        <div className="grid w-full max-w-md gap-2 sm:grid-cols-2">
          <Button size="lg" render={<a href="/dashboard/machines" />}>
            View computers
          </Button>
          <Button size="lg" variant="secondary" render={<a href="/docs" />}>
            Read docs
          </Button>
        </div>
      </section>
    </SiteLayout>
  );
}
