import { useState } from "react";
import { PageTitle, Section } from "@/components/page.tsx";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { api, attempt } from "./api.ts";
import { Guidance } from "./Guidance.tsx";
import { copyProject, goHome, updateProject, useApp } from "./store.ts";

/** What an app is called, how Claude works on it, and what can be done with it as a whole. */
export function AppSettings() {
  const project = useApp((s) => s.open!.project);
  const change = (patch: Parameters<typeof updateProject>[1]) => void updateProject(project, patch);

  return (
    <div className="space-y-9">
      <PageTitle title="Settings">Saved as you go. Claude follows them from your next message.</PageTitle>

      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="app-name">Name</FieldLabel>
          <Input
            key={project.name}
            id="app-name"
            defaultValue={project.name}
            maxLength={60}
            className="selectable"
            onBlur={(e) => {
              const name = e.target.value.trim();
              if (!name) e.target.value = project.name;
              else if (name !== project.name) change({ name });
            }}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
        </Field>
        <Guidance value={project} unset="Same as my other apps" placeholder="Who uses this app, words to use or avoid, rules it must follow." onChange={change} />
      </FieldGroup>

      <Section title="Its folder">
        <p className="leading-relaxed text-muted-foreground">Everything Claude writes is here, and it’s yours.</p>
        <p className="selectable break-all text-muted-foreground">{project.path}</p>
        <Button variant="outline" className="mt-3" onClick={() => void attempt(api("projects.reveal", { id: project.id }))}>
          Show the folder
        </Button>
      </Section>

      <Section title="Copy, put away or remove">
        <div className="divide-y rounded-xl border">
          <Action text="Try something big on a copy, or use this app as the start of another. Information typed into the app stays with this one.">
            <Button variant="outline" onClick={() => void copyProject(project.id)}>
              Make a copy
            </Button>
          </Action>
          <Action
            text={project.archived ? "This app is put away. Everything in it is as you left it." : "Takes it off your main list and keeps everything. You can bring it back at any time."}
          >
            <Button variant="outline" onClick={() => change({ archived: !project.archived })}>
              {project.archived ? "Bring back" : "Put away"}
            </Button>
          </Action>
          <Action text="Removes it from Hewr. The folder stays on this computer.">
            <Remove />
          </Action>
        </div>
      </Section>
    </div>
  );
}

const Action = ({ text, children }: { text: string; children: React.ReactNode }) => (
  <div className="flex items-center gap-6 p-4">
    <p className="min-w-0 flex-1 leading-relaxed text-muted-foreground">{text}</p>
    {children}
  </div>
);

function Remove() {
  const { id, name } = useApp((s) => s.open!.project);
  const [refused, setRefused] = useState<string | null>(null);
  return (
    <AlertDialog onOpenChange={() => setRefused(null)}>
      <AlertDialogTrigger render={<Button variant="outline" />}>Remove…</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {name} from Hewr?</AlertDialogTitle>
          <AlertDialogDescription>
            Your chats about it will be deleted for good, and Hewr can’t open the app again. Its folder, with every version, stays where it is.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {refused && <FieldError>{refused}</FieldError>}
        <AlertDialogFooter>
          <AlertDialogCancel>Keep it</AlertDialogCancel>
          <Button
            variant="destructive"
            onClick={() =>
              api("projects.forget", { id }).then(goHome, (error) => setRefused(error?._tag === "Refused" ? error.message : "That didn’t work. Please try again."))
            }
          >
            Remove this app
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
