import type { Address, PartsView } from "@hewr/contracts";
import { ChevronRight, Copy } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { toast } from "sonner";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { api, attempt } from "./api.ts";
import { SigningIn, type Work } from "./Parts.tsx";
import { useApp } from "./store.ts";

/** The two ways to use a domain. The first leaves everything they have alone. */
const WAYS = [
  { key: "part", title: "A subdomain", like: "app.yourshop.com", about: "Your domain, website and email stay where they are. You add one line." },
  { key: "whole", title: "The whole domain", like: "yourshop.com", about: "Your Cloudflare account looks after the domain, and Hewr copies the settings of your email. You change two lines." },
] as const;

/** A domain of the user's own, bought anywhere: asking for one, and what is left to do for it. */
export function OwnAddress({ view, work }: { view: PartsView; work: Work }) {
  const { address } = view;
  if (!address) return <Bring view={view} id={work.id} />;
  if (address.state === "online" || address.state === "resting") return null; // The page above has it.
  return <Pending address={address} work={work} failed={view.problem !== null} />;
}

function Bring({ view, id }: { view: PartsView; id: string }) {
  const [open, setOpen] = useState(false);
  const [doing, setDoing] = useState<"signing" | "looking" | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const [way, setWay] = useState<(typeof WAYS)[number]["key"]>("part");
  const whole = way === "whole";
  const need = whole ? "domains" : "pages";
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("domain")).trim();
    const show = (next: PartsView) => useApp.getState().current === id && useApp.setState({ parts: next });
    setRefused(null);
    if (!view[need]) {
      setDoing("signing");
      const signed = await attempt(api("parts.signIn", { id, also: need }));
      if (!signed?.[need] || signed.problem) {
        setDoing(null);
        return setRefused(signed?.problem?.text ?? null);
      }
      show(signed);
    }
    setDoing("looking");
    const next = await attempt(api("address.plan", { id, name, whole }));
    setDoing(null);
    if (next?.problem) return setRefused(next.problem.text);
    if (!next) return;
    setOpen(false);
    show(next);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (doing) return;
        setOpen(next);
        setRefused(null);
      }}
    >
      <DialogTrigger render={<button type="button" className="flex w-full items-center gap-3 rounded-xl border px-3.5 py-3 text-left hover:bg-muted" />}>
        <span className="min-w-0 flex-1">
          <span className="block font-medium">Use your own domain</span>
          <span className="block text-muted-foreground">All of it, or only a subdomain like app.yourshop.com</span>
        </span>
        <ChevronRight size={16} aria-hidden className="shrink-0 text-muted-foreground" />
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Use your own domain</DialogTitle>
          <DialogDescription>First you see what will change. Nothing happens until you agree.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit}>
          <FieldGroup>
            <Field>
              <FieldLabel id="way">Where should your app be?</FieldLabel>
              <ToggleGroup
                aria-labelledby="way"
                variant="outline"
                orientation="vertical"
                className="w-full"
                disabled={doing !== null}
                value={[way]}
                onValueChange={([next]) => {
                  if (!next) return; // One of them is always chosen.
                  setWay(next as typeof way);
                  setRefused(null);
                }}
              >
                {WAYS.map(({ key, title, like, about }) => (
                  <ToggleGroupItem key={key} value={key} className="h-auto w-full flex-col items-start gap-0.5 px-3.5 py-2.5 text-left whitespace-normal aria-pressed:border-foreground">
                    <span>
                      {title}, <span className="font-normal">like {like}</span>
                    </span>
                    <span className="font-normal text-muted-foreground">{about}</span>
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </Field>
            <Field>
              <FieldLabel htmlFor="domain">{whole ? "Domain" : "Subdomain"}</FieldLabel>
              <Input id="domain" name="domain" required maxLength={300} placeholder={whole ? "yourshop.com" : "app.yourshop.com"} autoComplete="off" autoCapitalize="none" spellCheck={false} className="selectable" aria-describedby="domain-help" disabled={doing !== null} />
              <FieldDescription id="domain-help">{whole ? "Do you have a website there already? Choose a subdomain to keep both." : "Choose any word to go in front of your domain, like app, shop or book."}</FieldDescription>
            </Field>
            {!view[need] && !doing && <p className="text-muted-foreground">{whole ? "Cloudflare will ask you to let Hewr look after your domains there." : "Cloudflare will ask you to let Hewr set up the subdomain there, with Pages."}</p>}
            {refused && <FieldError>{refused}</FieldError>}
            {doing === "signing" ? (
              <SigningIn id={id} />
            ) : (
              <Button type="submit" disabled={doing !== null}>
                {doing ? "Looking at the domain…" : "Continue"}
              </Button>
            )}
          </FieldGroup>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const MINUTE = 60_000;
function Pending({ address, work, failed }: { address: Address; work: Work; failed: boolean }) {
  const { name, domain, state, seller, servers, line, secured, email, copied, arrived } = address;
  const { id, doing, go } = work;
  const [leaving, setLeaving] = useState(false);
  const waits = state !== "lost" && !failed && !doing;
  useEffect(() => {
    if (!waits) return;
    const again = setInterval(async () => {
      const next = await attempt(api("address.check", { id }));
      // Not while the user is reading what something would change.
      if (next && useApp.getState().current === id && !useApp.getState().parts?.plan) useApp.setState({ parts: next });
    }, MINUTE);
    return () => clearInterval(again);
  }, [id, waits]);
  const at = seller?.name || (line ? "where your domain’s settings are" : "where you bought it");
  const enter = line ? [{ label: "Type", value: "CNAME" }, { label: "Name", value: line.name }, { label: "Points to", value: line.target }] : servers.map((value) => ({ label: "", value }));
  const todo = state === "waiting" && !arrived;
  return (
    <section aria-label={name} className="space-y-4 rounded-xl border p-4">
      <div>
        <h2 className="font-medium break-all">{name}</h2>
        <p className="text-muted-foreground">
          {state === "lost"
            ? "It no longer leads to your app, because something was changed at Cloudflare."
            : state === "finishing"
              ? "Almost there. The new address starts working in a few minutes."
              : arrived
                ? line ? "Your line has arrived. Cloudflare is getting the address ready, which usually takes a few minutes." : "Your change has arrived. Cloudflare is checking it, which can take a few hours."
                : `One thing left for you to do, ${seller?.name ? `at ${at}` : at}.`}
        </p>
      </div>
      {todo && (
        <>
          <p>{line ? `Your website and email at ${domain} stay exactly as they are.` : email ? `Your email at ${email} keeps working: Hewr copied its settings.` : `Hewr found no email at ${domain}. If you do use email with it, stop here, or it will stop working.`}</p>
          <ol className="list-decimal space-y-2 pl-5">
            {secured && <li>Turn off DNSSEC for {domain} first, and wait a day. Otherwise the domain stops working for a while.</li>}
            {seller?.steps.map((step, index) => (
              <li key={step}>
                {step}{" "}
                {index === 0 && seller.link && (
                  <a className="underline underline-offset-4" href={seller.link} target="_blank" rel="noreferrer">
                    Open the page
                  </a>
                )}
              </li>
            ))}
            {line && <li>Fill in what is below, and save. If there is already a line with this name, change that one instead.</li>}
          </ol>
          <ul className="divide-y rounded-xl border">
            {enter.map(({ label, value }) => (
              <li key={value} className="flex items-center gap-3 py-1.5 pr-1.5 pl-3.5">
                {label && <span className="w-20 shrink-0 text-muted-foreground">{label}</span>}
                <span className="selectable min-w-0 flex-1 break-all">{value}</span>
                <Button variant="ghost" size="sm" aria-label={`Copy ${value}`} onClick={() => void navigator.clipboard.writeText(value).then(() => toast("Copied."))}>
                  <Copy /> Copy
                </Button>
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground">It can take from a few minutes to a day. Hewr looks every minute while this page is open, and until then nothing changes for anyone.</p>
          {copied.length > 0 && (
            <details className="text-muted-foreground">
              <summary>Settings that were copied, for someone technical</summary>
              <pre className="selectable mt-2 max-h-40 overflow-auto text-xs">{copied.join("\n")}</pre>
            </details>
          )}
        </>
      )}
      {!doing && (
        <div className="flex gap-2">
          {state !== "lost" && (
            <Button variant="outline" onClick={() => void go("site", "Looking…", api("address.check", { id }))}>
              Check now
            </Button>
          )}
          <Button variant="ghost" onClick={() => setLeaving(true)}>
            Stop using it…
          </Button>
        </div>
      )}
      <Leave address={address} work={work} open={leaving} onOpenChange={setLeaving} />
    </section>
  );
}

export const Leave = ({ address, work: { id, go }, open, onOpenChange }: { address: Address; work: Work; open: boolean; onOpenChange: (open: boolean) => void }) => (
  <AlertDialog open={open} onOpenChange={onOpenChange}>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>Stop using {address.name}?</AlertDialogTitle>
        <AlertDialogDescription>
          {address.line
            ? `Your app stays online at the link it had before. Afterwards, also remove the line called “${address.line.name}” ${address.seller?.name ? `at ${address.seller.name}` : "where your domain’s settings are"}, so that nobody else can use the address. Everything else about ${address.domain} stays as it is. If the line led somewhere else before, the history below says where.`
            : "Your app stays online at the link it had before. The domain stays yours, and stays in your Cloudflare account with its email. If something else was at this address before, it comes back."}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>Keep it</AlertDialogCancel>
        <AlertDialogAction
          variant="destructive"
          onClick={() => {
            onOpenChange(false);
            void go("site", "One moment…", api("address.leave", { id }));
          }}
        >
          Stop using it
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
);
