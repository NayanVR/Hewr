import type { PartsView, Service } from "@hewr/contracts";
import { CircleCheck, CircleDashed } from "lucide-react";
import { type FormEvent, useState } from "react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { api, attempt } from "./api.ts";
import { Doing, type Work } from "./Parts.tsx";
import { useApp } from "./store.ts";

type Where = "online" | "preview";
const STATE: Record<Service["online"], string> = {
  connected: "Connected",
  needed: "Not connected",
  offline: "Connect it once your app is online",
  unknown: "Couldn’t be checked",
};

/** Other companies' services the app works with. */
export const Services = ({ view, work }: { view: PartsView; work: Work }) => (
  <ul className="divide-y rounded-xl border">
    {view.services.map((service) => (
      <li key={service.key} className="p-3.5">
        <ServiceCard service={service} work={work} brief />
      </li>
    ))}
  </ul>
);

/** The same card for each, whatever it is, on the Online page and in the chat. `brief`: only how it stands and what to do next, with the rest a click away. */
export function ServiceCard({ service, work, brief = false }: { service: Service; work: Work; brief?: boolean }) {
  const { id, doing, go } = work;
  const { key, label, about, online, whose, limit, preview } = service;
  const disconnect = (where: Where) => go("services", "Disconnecting…", api("services.disconnect", { id, service: key, where }));
  const connected = online === "connected";
  const Icon = connected ? CircleCheck : CircleDashed;
  const reached = connected && limit && limit.today >= limit.perDay;
  return (
    <div className="flex items-start gap-3">
      <Icon size={16} aria-hidden className={`mt-0.5 shrink-0 ${connected ? "text-app" : "text-muted-foreground"}`} />
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="font-medium">{label}</h3>
            {about && !brief && <p>{about}</p>}
            <p className={reached ? "text-destructive" : "text-muted-foreground"}>
              {reached ? `Paused until tomorrow: ${limit.perDay} sent today` : connected && whose ? whose : online === "offline" && limit ? "Connected again when your app is online" : STATE[online]}
            </p>
          </div>
          {!doing && online === "needed" && <Connect service={service} where="online" id={id} button="Connect…" />}
        </div>
        {!brief && !connected && <Facts service={service} />}
        <details className="text-muted-foreground">
          <summary>{connected ? "Limit and settings" : "More"}</summary>
          <div className="mt-2 space-y-3">
            {about && brief && <p>{about}</p>}
            {connected && limit && <Limit key={limit.perDay} service={key} label={label} limit={limit} work={work} />}
            {(brief || connected) && <Facts service={service} />}
            {!doing && (
              <div className="flex flex-wrap gap-2">
                {connected && <Connect service={service} where="online" id={id} button="Use another account…" />}
                {connected && <Disconnect label={label} onConfirm={() => disconnect("online")} />}
                {preview ? (
                  <Button variant="ghost" size="sm" onClick={() => disconnect("preview")}>
                    Stop sending from the preview
                  </Button>
                ) : (
                  <Connect service={service} where="preview" id={id} button="Really send from the preview…" />
                )}
              </div>
            )}
          </div>
        </details>
        <Doing work={work} about="services" />
      </div>
    </div>
  );
}

/** What it costs and takes: what someone wants to know before they decide. */
const Facts = ({ service: { cost, prices, before, online } }: { service: Service }) => (
  <div className="space-y-1 text-muted-foreground">
    {cost && (
      <p>
        {cost}{" "}
        {prices && (
          <a className="underline underline-offset-4" href={prices} target="_blank" rel="noreferrer">
            All prices
          </a>
        )}
      </p>
    )}
    {online !== "connected" && before.map((line) => <p key={line}>{line}</p>)}
  </div>
);

/** So that a mistake in the app can't run up a bill, or send people hundreds of messages. */
function Limit({ service, label, limit: { perDay, today }, work }: { service: string; label: string; limit: NonNullable<Service["limit"]>; work: Work }) {
  const [wanted, setWanted] = useState(String(perDay));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void work.go("services", "Changing the limit…", api("services.limit", { id: work.id, service, perDay: Number(wanted) }));
  };
  return (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <label className="flex items-center gap-2">
        At most
        <Input type="number" min={1} max={10_000} required aria-label={`The most ${label} may send in a day`} className="h-8 w-20" value={wanted} onChange={(event) => setWanted(event.target.value)} />
        times a day
      </label>
      {wanted !== String(perDay) && !work.doing ? (
        <Button type="submit" variant="outline" size="sm">
          Save
        </Button>
      ) : (
        <span>{today} in the last day</span>
      )}
    </form>
  );
}

function Connect({ service, where, id, button }: { service: Service; where: Where; id: string; button: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const { label, keys, steps, known } = service;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const values = Object.fromEntries(keys.map(({ name }) => [name, String(form.get(name)).trim()]));
    setBusy(true);
    setRefused(null);
    const next = await attempt(api("services.connect", { id, service: service.key, where, values }));
    setBusy(false);
    if (next?.problem) return setRefused(next.problem.text);
    if (!next) return;
    setOpen(false);
    if (useApp.getState().current === id) useApp.setState({ parts: next });
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
        setRefused(null);
      }}
    >
      <DialogTrigger render={<Button variant="outline" size="sm" />}>{button}</DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{where === "online" ? `Connect ${label}` : `Try ${label} in the preview`}</DialogTitle>
          <DialogDescription>
            {where === "online"
              ? "Locked away in your own Cloudflare account. Neither the AI nor your app ever sees it."
              : "Messages are then really sent, at most 20 a day, and may cost money. Kept on this computer only."}
          </DialogDescription>
        </DialogHeader>
        {where === "online" && (service.cost || service.before.length > 0) && (
          <details className="text-muted-foreground">
            <summary>What it costs and what you need</summary>
            <div className="mt-2">
              <Facts service={service} />
            </div>
          </details>
        )}
        {steps.length > 0 && (
          <ol className="list-decimal space-y-2 pl-5">
            {steps.map(({ text, link }) => (
              <li key={text}>
                {text}{" "}
                {link && (
                  <a className="underline underline-offset-4" href={link} target="_blank" rel="noreferrer">
                    Open the page
                  </a>
                )}
              </li>
            ))}
          </ol>
        )}
        {!known && <p className="text-muted-foreground">The AI wrote what this asks for, and Hewr hasn’t checked it. Get these only from {label}’s own website.</p>}
        <form onSubmit={submit}>
          <FieldGroup>
            {keys.map(({ name, label: title, help }) => (
              <Field key={name}>
                <FieldLabel htmlFor={name}>{title}</FieldLabel>
                <Input id={name} name={name} type="password" required maxLength={5_000} autoComplete="off" className="selectable" aria-describedby={help ? `${name}-help` : undefined} />
                {help && <FieldDescription id={`${name}-help`}>{help}</FieldDescription>}
              </Field>
            ))}
            {refused && <FieldError>{refused}</FieldError>}
            <Button type="submit" disabled={busy}>
              {busy ? "Checking…" : "Connect"}
            </Button>
          </FieldGroup>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const Disconnect = ({ label, onConfirm }: { label: string; onConfirm: () => void }) => (
  <AlertDialog>
    <AlertDialogTrigger render={<Button variant="ghost" size="sm" />}>Disconnect…</AlertDialogTrigger>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>Disconnect {label}?</AlertDialogTitle>
        <AlertDialogDescription>
          Your app online stops using it at once. Everything saved in your app stays. To connect it again you need its keys, because Hewr doesn’t keep them.
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>Keep it</AlertDialogCancel>
        <AlertDialogAction variant="destructive" onClick={onConfirm}>
          Disconnect
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
);
