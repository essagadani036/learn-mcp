import type { ReactNode } from "react";

// The form part of the library: the labelled field and the action row every
// form widget shares, so the order form and the dashboard's quick order form
// look and behave the same.

export function FormField(props: {
  id: string;
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="field">
      <label htmlFor={props.id}>{props.label}</label>
      {props.children}
      {props.hint ? (
        <p className="hint" id={`${props.id}-hint`}>
          {props.hint}
        </p>
      ) : null}
    </div>
  );
}

export function FormActions({ children }: { children: ReactNode }) {
  return <div className="actions">{children}</div>;
}
