"use client";

import { type ReactNode } from "react";
import { TransitionController } from "./TransitionController";
import { PageReveal } from "./PageReveal";

interface ClientShellProps {
  children: ReactNode;
}

export function ClientShell({ children }: ClientShellProps) {
  return (
    <>
      <TransitionController />
      <main className="relative z-10 min-h-screen">
        <PageReveal>{children}</PageReveal>
      </main>
    </>
  );
}
