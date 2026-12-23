import Link from "next/link";
import { CheckCircleIcon, CircleDashedIcon } from "@phosphor-icons/react/dist/ssr";
import { setupChecklist, type SetupItem } from "@/server/setup-checklist";
import { buttonVariants } from "@/components/ui/button";

const linkClass = buttonVariants({ variant: "outline", size: "sm" });

function ItemLink({ link }: { link: SetupItem["link"] }) {
  return link.href.startsWith("/") ? (
    <Link href={link.href} className={linkClass}>
      {link.label}
    </Link>
  ) : (
    <a href={link.href} className={linkClass}>
      {link.label}
    </a>
  );
}

/** Server-rendered list of what an operator has set up and what is left. */
export async function AdminSetupChecklist({ userId }: { userId: string }) {
  const items = await setupChecklist(userId);
  if (items.length === 0) return null;
  const done = items.filter((item) => item.done).length;

  return (
    <section aria-labelledby="setup-checklist-heading" className="overflow-hidden rounded-lg bg-card shadow-border-small">
      <div className="border-b px-4 py-3">
        <h2 id="setup-checklist-heading" className="text-title-3">
          Set-up checklist
        </h2>
        <p className="mt-0.5 text-label text-muted-foreground">
          {done} of {items.length} done.
        </p>
      </div>
      <ul className="hairline-y">
        {items.map((item) => {
          const Mark = item.done ? CheckCircleIcon : CircleDashedIcon;
          return (
            <li key={item.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
              <div className="flex min-w-0 flex-1 basis-64 items-start gap-3">
                <Mark
                  aria-hidden="true"
                  weight={item.done ? "fill" : "regular"}
                  className={item.done ? "mt-0.5 size-5 shrink-0 text-ready" : "mt-0.5 size-5 shrink-0 text-muted-foreground"}
                />
                <div className="min-w-0">
                  <h3 className="font-medium">{item.title}</h3>
                  <p className="text-caption">
                    {item.done ? "Done" : "Not done"}
                    {item.optional ? " · Optional" : null}
                  </p>
                  <p className="mt-0.5 text-label text-muted-foreground">{item.detail}</p>
                </div>
              </div>
              <ItemLink link={item.link} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
