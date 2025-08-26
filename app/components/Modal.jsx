"use client";

import { useEffect } from "react";

export default function Modal({
  open,
  title = "Notice",
  message = "",
  onClose,
  primaryAction, // { label, onClick }
  secondaryAction // { label, onClick }
}) {
  useEffect(() => {
    function onKey(e) {
      if (!open) return;
      if (e.key === "Escape") onClose?.();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[999] flex items-center justify-center"
      aria-modal="true"
      role="dialog"
      aria-labelledby="modal-title"
    >
      {/* backdrop */}
      <div
        className="absolute inset-0 bg-black/40"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* dialog */}
      <div className="relative w-full max-w-md mx-4 rounded-2xl bg-white shadow-xl ring-1 ring-slate-200">
        <div className="p-5">
          <h2 id="modal-title" className="text-lg font-semibold text-slate-900">
            {title}
          </h2>
          <div className="mt-2 text-sm text-slate-600 whitespace-pre-wrap">
            {message}
          </div>
        </div>

        <div className="px-5 pb-5 flex items-center justify-end gap-2">
          {secondaryAction && (
            <button
              type="button"
              onClick={secondaryAction.onClick}
              className="inline-flex items-center rounded-md border border-slate-300 px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              {secondaryAction.label}
            </button>
          )}
          <button
            type="button"
            onClick={
              primaryAction?.onClick
                ? primaryAction.onClick
                : onClose
            }
            className="inline-flex items-center rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700"
          >
            {primaryAction?.label || "OK"}
          </button>
        </div>
      </div>
    </div>
  );
}