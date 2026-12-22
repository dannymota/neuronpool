import { Laptop, Lock, Server, User } from "lucide-react";

import { Code, DocSection, DocsLayout } from "@/components/docs";
import { Panel } from "@/components/kit";
import { LEVEL_NAMES } from "@/lib/levels";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export type SecurityProps = { origin: string };

const PATH = [
  { icon: User, title: "You", text: "You send a request over a secure connection." },
  { icon: Server, title: "NeuronPool", text: "We encrypt it for one computer, store only the encrypted copy and delete it after 7 days." },
  { icon: Laptop, title: "The computer that answers", text: "It decrypts the request to answer it. Its owner could read it." },
  { icon: Lock, title: "The way back", text: "The answer is encrypted again. We decrypt it only to deliver it to you." },
];

const LEVELS = [
  { id: "none" as const, who: "Unverified computers", where: "Your own pools and computers", read: "Yes" },
  { id: "software" as const, who: "Computers that report an official NeuronPool app and answer a check every 5 minutes", where: "Network and pool requests", read: "Yes" },
  { id: "edr" as const, who: "The same, and a company’s security software also confirms the computer is theirs", where: "Company pools", read: "Yes" },
];

const VERIFY = `import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";

const text = new TextEncoder();
const bytes = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const message = new Uint8Array([...text.encode(inferenceId), ...sha256(text.encode(content))]);
ed25519.verify(bytes(attestation), message, bytes(signPubkey));`;

export default function Security({ origin }: SecurityProps) {
  return (
    <DocsLayout
      path="/security/trust-levels"
      title="How Security Works"
      intro="Each request stays encrypted until it reaches the computer that answers it. That computer’s owner could read it, so choose your members with care."
      toc={[
        { id: "path", label: "Request Path" },
        { id: "levels", label: "Computer Checks" },
        { id: "answers", label: "Answer Checks" },
        { id: "choose", label: "Routing" },
        { id: "verify", label: "Verify an Answer" },
        { id: "details", label: "Technical Details" },
      ]}
    >
      <DocSection id="path" title="Request Path">
        <ol className="grid gap-3 sm:grid-cols-2">
          {PATH.map((step) => (
            <li key={step.title} className="flex items-start gap-4 rounded-2xl bg-muted p-5">
              <span className="flex size-12 shrink-0 items-center justify-center rounded-lg bg-accent text-signal">
                <step.icon className="size-6" strokeWidth={1.75} aria-hidden="true" />
              </span>
              <div>
                <p className="font-bold">{step.title}</p>
                <p className="mt-1 text-muted-foreground">{step.text}</p>
              </div>
            </li>
          ))}
        </ol>
        <p className="max-w-[62ch]">Requests and answers are never written to our logs, and no model is trained on them.</p>
      </DocSection>
      <DocSection id="levels" title="Computer Checks">
        <p className="max-w-[62ch]">Each computer has a trust level. The level says how much we have verified. No level means the owner can’t look.</p>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Level</TableHead>
              <TableHead>Meaning</TableHead>
              <TableHead>Used for</TableHead>
              <TableHead>Owner could read</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {LEVELS.map((level) => (
              <TableRow key={level.id}>
                <TableCell className="font-bold">{LEVEL_NAMES[level.id]}</TableCell>
                <TableCell label="Meaning" className="min-w-56 whitespace-normal">{level.who}</TableCell>
                <TableCell label="Used for" className="min-w-40 whitespace-normal">{level.where}</TableCell>
                <TableCell label="Owner could read">{level.read}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <p className="max-w-[62ch]">A computer reports which app it runs, and we cannot inspect it to be certain. Network computers also have to pass test questions, and stop getting requests when their answers fail two checks.</p>
      </DocSection>
      <DocSection id="answers" title="Answer Checks">
        <p className="max-w-[62ch]">
          About 2 in 100 network answers trigger a test question, which a second computer with a different owner recomputes. One mismatch lowers the computer’s score. Two from different owners remove it from the network.{" "}
          <a className="link" href="/docs/verifiable-inference">
            How answer checks work
          </a>
        </p>
      </DocSection>
      <DocSection id="choose" title="Routing">
        <p className="max-w-[62ch]">For private work, route to your own computers or a trusted pool. From code, set one of these headers.</p>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Header</TableHead>
              <TableHead>Effect</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {[
              ["X-NeuronPool-Route: self", "Only your own computers answer"],
              ["X-NeuronPool-Route: pool", "Only the key’s pool answers"],
              ["X-NeuronPool-Min-Trust: software", "The lowest level for network computers. This is the default"],
              ["X-NeuronPool-Min-Trust: edr", "Only computers a company’s security software confirms"],
            ].map(([header, effect]) => (
              <TableRow key={header}>
                <TableCell className="font-bold whitespace-normal [overflow-wrap:anywhere]">{header}</TableCell>
                <TableCell label="Effect" className="min-w-[min(11rem,55vw)] whitespace-normal">{effect}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <p className="max-w-[62ch]">Each answer comes back with X-NeuronPool-Trust, the level of the computer that answered.</p>
      </DocSection>
      <DocSection id="verify" title="Verify an Answer">
        <p className="max-w-[62ch]">
          The computer signs each answer. Take X-NeuronPool-Attestation and Inference-Id from the reply, or attestation and id from the last chunk of a streamed one, find the computer’s public key at{" "}
          <a className="link" href={`${origin}/v1/providers/attestation`}>
            /v1/providers/attestation
          </a>
          , and run this. A pass means that key signed that answer.
        </p>
        <div className="rounded-2xl bg-muted">
          <Code code={VERIFY} className="sm:flex-col-reverse sm:items-stretch" />
        </div>
        <p className="max-w-[62ch]">
          You can also{" "}
          <a className="link" href="/verify">
            check that an app build is official
          </a>
          .
        </p>
      </DocSection>
      <DocSection id="details" title="Technical Details">
        <Accordion className="flex flex-col gap-2">
          {[
            {
              q: "How questions are locked",
              a: "Each job gets a fresh key pair. X25519 and HKDF-SHA256 agree on a key, and XChaCha20-Poly1305 seals the content. The database and the job queue hold only sealed content. The Worker that serves your request opens the reply in memory to write it to you, then drops the key.",
            },
            {
              q: "What a computer proves",
              a: "At sign-up and every 5 minutes it signs a fresh challenge, its build hash and its security settings with its Ed25519 key. The build hash must be on our list of official builds and not revoked. A computer that reports Secure Boot off drops to none. The hash is reported by the computer itself, so it is a signal and not proof.",
            },
            {
              q: "Before a computer serves the network",
              a: "It passes 20 test questions and stays online for at least 24 hours. After that its score has to stay above 40, and it has to return the data our answer checks need.",
            },
            {
              q: "The hardware level",
              a: "The API accepts a fourth level named hardware for computers that could prove the owner can’t look. No computer holds it, so asking for it returns 503 instead of a lower level.",
            },
            {
              q: "Official builds",
              a: "Each release is signed with an offline key and recorded in the public Sigstore Rekor log. Anyone can look up a build there without asking us.",
            },
          ].map((item, index) => (
            <AccordionItem key={item.q} value={String(index)}>
              <AccordionTrigger>{item.q}</AccordionTrigger>
              <AccordionContent className="max-w-[62ch] text-muted-foreground">{item.a}</AccordionContent>
            </AccordionItem>
          ))}
        </Accordion>
      </DocSection>
      <Panel>
        <h2 className="text-lead font-bold">Full Control</h2>
        <p className="mt-2 max-w-[62ch]">
          Run the whole service on your own servers, so nothing passes through ours.{" "}
          <a className="link" href="/docs/self-hosting">
            Self-hosting guide
          </a>
        </p>
      </Panel>
    </DocsLayout>
  );
}
