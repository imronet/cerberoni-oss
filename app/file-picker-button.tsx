"use client";

import { Upload } from "lucide-react";
import { useRef, type ChangeEventHandler } from "react";

export default function FilePickerButton({ label, accept, disabled, multiple, describedBy, onChange }: {
  label: string;
  accept: string;
  disabled?: boolean;
  multiple?: boolean;
  describedBy?: string;
  onChange: ChangeEventHandler<HTMLInputElement>;
}) {
  const input = useRef<HTMLInputElement>(null);

  return <>
    <button type="button" className="secondary compact file-picker-button" disabled={disabled}
      aria-describedby={describedBy} onClick={() => input.current?.click()}>
      <Upload size={14} aria-hidden />
      {label}
    </button>
    <input ref={input} type="file" accept={accept} disabled={disabled} multiple={multiple} hidden onChange={onChange} />
  </>;
}
