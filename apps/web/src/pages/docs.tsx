import { CodeTabs, DocSection, DocsLayout } from "@/components/docs";
import type { SiteUser } from "@/components/site";
import { Button } from "@/components/ui/button";
import { Item, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "@/components/ui/item";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export type DocsProps = { user: SiteUser; origin: string };

const TOC = [
  { id: "start", label: "Quick Start" },
  { id: "addresses", label: "Addresses" },
  { id: "media", label: "Pictures, Sound and Video" },
  { id: "where", label: "Routing" },
  { id: "keys", label: "Keys From Code" },
  { id: "errors", label: "Errors" },
  { id: "guides", label: "Guides" },
];

const ROUTES = [
  { path: "POST /v1/chat/completions", use: "Chat, in the OpenAI format" },
  { path: "POST /v1/responses", use: "Responses, in the OpenAI format" },
  { path: "POST /v1/messages", use: "Messages, in the Anthropic format" },
  { path: "POST /v1/completions", use: "Text completion" },
  { path: "POST /v1/embeddings", use: "Embeddings for search" },
  { path: "POST /v1/images/generations", use: "Generate an image" },
  { path: "POST /v1/audio/transcriptions", use: "Transcribe speech" },
  { path: "POST /v1/audio/speech", use: "Read text aloud" },
  { path: "POST /v1/videos", use: "Generate a video" },
  { path: "GET /v1/videos", use: "List your videos" },
  { path: "GET /v1/videos/{id}", use: "Progress of a video, and its link once made" },
  { path: "DELETE /v1/videos/{id}", use: "Stop and remove a video" },
  { path: "GET /v1/models", use: "Available models" },
  { path: "GET /v1/models/{id}", use: "One model, with its price and context length" },
];

const MEDIA_FIELDS = [
  { use: "Pictures in questions", fields: "image_url", limits: "Chat models marked “reads pictures” on Models. Send the picture itself as data:image/jpeg;base64, up to about 900 KB." },
  { use: "Pictures", fields: "size, n, steps, guidance, seed, negative_prompt, output_format, response_format", limits: "Sides from 64 to 2,048 in steps of 16. n from 1 to 4. steps from 1 to 100. guidance from 0 to 30. png, jpeg or webp. Links last an hour." },
  { use: "Videos", fields: "size, seconds, steps, guidance, seed, negative_prompt", limits: "832x480 and 2 seconds unless you say otherwise. Up to 10 seconds. Links last an hour." },
  { use: "Speech", fields: "voice, speed, response_format", limits: "speed from 0.25 to 4. wav or pcm." },
  { use: "Recordings", fields: "file, language, response_format", limits: "json or text. Charged for the seconds in the recording." },
];

const KEY_ROUTES = [
  { path: "POST /v1/api-keys", use: "Create a key. Send name, and pool_id to tie it to a pool." },
  { path: "GET /v1/api-keys", use: "List your keys" },
  { path: "PATCH /v1/api-keys/{id}", use: "Set limits. Send rpm for requests a minute and tpm for tokens a minute." },
  { path: "DELETE /v1/api-keys/{id}", use: "Remove a key" },
  { path: "POST /v1/host-tokens", use: "Create a token that signs a computer in: neuronpool login --token" },
  { path: "GET /v1/host-tokens", use: "List computer tokens" },
  { path: "DELETE /v1/host-tokens/{id}", use: "Remove a computer token" },
];

const PLACES = [
  { value: "pool", meaning: "Only the key’s pool. Always free." },
  { value: "prefer-pool", meaning: "The pool first. The default for pool keys." },
  { value: "self", meaning: "Only your own computers. Always free." },
  { value: "public", meaning: "The network. Uses your credits." },
];

const ERRORS = [
  { code: "400", meaning: "A field has a value the model can’t use. param names it, and message says what fits." },
  { code: "401", meaning: "The key is invalid or was removed. Create a new one." },
  { code: "402", meaning: "Out of credits, or your monthly limit is reached. Pools are free." },
  { code: "404", meaning: "No model has that name. Pick one from /v1/models." },
  { code: "413", meaning: "The request is over 1.25 MB or 2,048 messages. Send less, or smaller pictures." },
  { code: "429", meaning: "Computers are busy, or a limit is reached. Wait for the time in Retry-After." },
  { code: "503", meaning: "No online computer has that model. Try again later, or pick another." },
];

const GUIDES = [
  { href: "/docs/coding-agents", title: "Connect Apps", text: "Settings for Claude Code, Cursor, Cline and more." },
  { href: "/cli", title: "Add Computer", text: "One command on Mac, Windows or Linux." },
  { href: "/security/trust-levels", title: "How Security Works", text: "Who can read what. How computers are checked." },
  { href: "/docs/self-hosting", title: "Self-Hosting", text: "Docker, Kubernetes or Cloudflare." },
];

export default function Docs({ user, origin }: DocsProps) {
  const base = `${origin}/v1`;
  return (
    <DocsLayout
      user={user}
      path="/docs"
      title="API"
      intro="Works with anything built for the OpenAI API. Change the base URL and key."
      toc={TOC}
    >
      <DocSection id="start" title="Quick Start">
        <p className="max-w-[62ch]">Open your pool, create a key, and paste it where the code says sk-neuronpool. Requests stay in the pool and are free.</p>
        <Button className="w-fit" render={<a href="/dashboard/pools" />}>
          Get pool key
        </Button>
        <CodeTabs
          label="Language"
          tabs={[
            {
              id: "python",
              label: "Python",
              code: `from openai import OpenAI\n\nclient = OpenAI(\n    base_url="${base}",\n    api_key="sk-neuronpool-",\n)\n\nanswer = client.chat.completions.create(\n    model="gpt-oss-20b",\n    messages=[{"role": "user", "content": "Explain what a mutex is."}],\n)\nprint(answer.choices[0].message.content)`,
            },
            {
              id: "javascript",
              label: "JavaScript",
              code: `import OpenAI from "openai";\n\nconst client = new OpenAI({\n  baseURL: "${base}",\n  apiKey: "sk-neuronpool-",\n});\n\nconst answer = await client.chat.completions.create({\n  model: "gpt-oss-20b",\n  messages: [{ role: "user", content: "Explain what a mutex is." }],\n});\nconsole.log(answer.choices[0].message.content);`,
            },
            {
              id: "curl",
              label: "curl",
              code: `curl ${base}/chat/completions \\\n  -H "Authorization: Bearer sk-neuronpool-" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"gpt-oss-20b","messages":[{"role":"user","content":"Explain what a mutex is."}]}'`,
            },
          ]}
        />
      </DocSection>
      <DocSection id="addresses" title="Addresses">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Address</TableHead>
              <TableHead>Purpose</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {ROUTES.map((route) => (
              <TableRow key={route.path}>
                <TableCell className="font-bold whitespace-normal [overflow-wrap:anywhere]">{route.path}</TableCell>
                <TableCell label="Purpose" className="whitespace-normal">{route.use}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </DocSection>
      <DocSection id="media" title="Pictures, Sound and Video">
        <CodeTabs
          label="Kind"
          tabs={[
            {
              id: "picture",
              label: "Picture",
              code: `curl ${base}/images/generations \\\n  -H "Authorization: Bearer sk-neuronpool-" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"flux-schnell","prompt":"A lighthouse at dusk","size":"1024x1024","response_format":"url"}'`,
            },
            {
              id: "question",
              label: "Question",
              code: `curl ${base}/chat/completions \\\n  -H "Authorization: Bearer sk-neuronpool-" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"huggingfacetb/smolvlm-256m-instruct","messages":[{"role":"user","content":[{"type":"text","text":"Describe this picture."},{"type":"image_url","image_url":{"url":"data:image/jpeg;base64,'$(base64 < photo.jpg | tr -d "\\n")'"}}]}]}'`,
            },
            {
              id: "recording",
              label: "Recording",
              code: `curl ${base}/audio/transcriptions \\\n  -H "Authorization: Bearer sk-neuronpool-" \\\n  -F model=whisper-small \\\n  -F file=@meeting.wav`,
            },
          ]}
        />
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Kind</TableHead>
              <TableHead>Fields</TableHead>
              <TableHead>Limits</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {MEDIA_FIELDS.map((row) => (
              <TableRow key={row.use}>
                <TableCell className="font-bold">{row.use}</TableCell>
                <TableCell label="Fields" className="whitespace-normal [overflow-wrap:anywhere]">{row.fields}</TableCell>
                <TableCell label="Limits" className="whitespace-normal">{row.limits}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </DocSection>
      <DocSection id="where" title="Routing">
        <p className="max-w-[62ch]">Your own computers answer when they hold the model. Send the header X-NeuronPool-Route to choose which computers may answer.</p>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Value</TableHead>
              <TableHead>Who answers</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {PLACES.map((place) => (
              <TableRow key={place.value}>
                <TableCell className="font-bold">{place.value}</TableCell>
                <TableCell label="Who answers" className="whitespace-normal">{place.meaning}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <p className="max-w-[62ch]">The answer comes back with X-NeuronPool-Pool when a pool handled it, and Inference-Id to look it up later.</p>
      </DocSection>
      <DocSection id="keys" title="Keys From Code">
        <p className="max-w-[62ch]">On Home, create a key that works with scripts that manage keys and computers. Send it as the Bearer token to rotate keys and enroll computers from a script. Making another key of this kind takes a signed-in browser.</p>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Address</TableHead>
              <TableHead>Purpose</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {KEY_ROUTES.map((route) => (
              <TableRow key={route.path}>
                <TableCell className="font-bold whitespace-normal [overflow-wrap:anywhere]">{route.path}</TableCell>
                <TableCell label="Purpose" className="whitespace-normal">{route.use}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </DocSection>
      <DocSection id="errors" title="Errors">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Code</TableHead>
              <TableHead>Fix</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {ERRORS.map((error) => (
              <TableRow key={error.code}>
                <TableCell className="font-bold">{error.code}</TableCell>
                <TableCell label="Fix" className="whitespace-normal">{error.meaning}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </DocSection>
      <DocSection id="guides" title="Guides">
        <ItemGroup className="grid gap-3 sm:grid-cols-2">
          {GUIDES.map((guide) => (
            <Item key={guide.href} className="items-start bg-muted p-5 hover:bg-accent" render={<a href={guide.href} />}>
              <ItemContent>
                <ItemTitle>{guide.title}</ItemTitle>
                <ItemDescription>{guide.text}</ItemDescription>
              </ItemContent>
            </Item>
          ))}
        </ItemGroup>
      </DocSection>
    </DocsLayout>
  );
}
