import { ArrowUp, type LucideIcon } from "lucide-react";
import type { FormEventHandler, InputHTMLAttributes, ReactNode } from "react";
import { BRAND } from "@/lib/branding";
import { ModuleIcon, type ModuleSymbol } from "./brand";

export function PageHeading({ id, title, children }: { id: string; title: string; children?: ReactNode }) {
  return <div className="page-heading">
    <h1 id={id}>{title}</h1>
    {children && <p>{children}</p>}
  </div>;
}

export function WorkspaceFlow({ id, title, visible = true, children, dock }: {
  id: string;
  title: string;
  visible?: boolean;
  children: ReactNode;
  dock?: ReactNode;
}) {
  return <section className="workspace-flow" aria-labelledby={id} hidden={!visible}>
    <h1 id={id} className="sr-only">{title}</h1>
    <div className="flow-scroll">{children}</div>
    {dock && <div className="flow-dock">{dock}</div>}
  </section>;
}

export function WorkspaceWelcome({ title, description, descriptionLang, symbol }: {
  title: string;
  description: string;
  descriptionLang?: string;
  symbol: ModuleSymbol;
}) {
  return <div className="cerberoni-welcome">
    <div className="welcome-mark" aria-hidden="true"><ModuleIcon symbol={symbol} /></div>
    <div className="welcome-copy">
      <h2 lang="en">{title}</h2>
      <p lang={descriptionLang}>{description}</p>
      <small lang="en">{BRAND.slogan}</small>
    </div>
  </div>;
}

export function WorkspaceComposer({ field, label, action, descriptionId, icon: Icon = ArrowUp, disabled, onSubmit, inlineEnd, children }: {
  field: InputHTMLAttributes<HTMLInputElement> & { id: string };
  label: string;
  action: string;
  descriptionId?: string;
  icon?: LucideIcon;
  disabled?: boolean;
  onSubmit: FormEventHandler<HTMLFormElement>;
  inlineEnd?: ReactNode;
  children?: ReactNode;
}) {
  return <form className="dock-form" onSubmit={onSubmit}>
    {children && <div className="dock-meta">{children}</div>}
    <div className="action-row">
      <label className="sr-only" htmlFor={field.id}>{label}</label>
      <input {...field} />
      {inlineEnd && <div className="dock-inline-end">{inlineEnd}</div>}
      <button className="dock-submit" type="submit" title={action} aria-label={action} aria-describedby={descriptionId} disabled={disabled}>
        <Icon size={19} aria-hidden />
      </button>
    </div>
  </form>;
}
