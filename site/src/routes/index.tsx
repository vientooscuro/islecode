import { createFileRoute } from "@tanstack/react-router";
import { useState, type MouseEvent } from "react";

import mark from "../../../port/assets/icon.png";
import { Desktop } from "../desktop";
import { Footer } from "../footer";
import { Icon, RustMark } from "../icon";
import {
  architectureOf,
  downloadFor,
  downloadsFor,
  latest,
  platformOf,
  repo,
  type Download,
  type Platform,
} from "../platform";
import { pageHead } from "../seo";

export const Route = createFileRoute("/")({
  head: () =>
    pageHead(
      "/",
      "RSCode: Visual Studio Code, Rebuilt in Rust",
      "Download RSCode, a native Rust and GPUI code editor for macOS, Linux and Windows. Keep your VS Code settings, keyboard shortcuts and extensions.",
    ),
  component: Page,
});

// Each icon has its own move while the pointer is on its button.
const platforms = [
  {
    os: "macos",
    name: "macOS",
    icon: "apple",
    hover: "group-hover/download:motion-safe:animate-wiggle",
  },
  {
    os: "linux",
    name: "Linux",
    icon: "linux",
    hover: "group-hover/download:motion-safe:animate-hop",
  },
  {
    os: "windows",
    name: "Windows",
    icon: "windows",
    hover: "group-hover/download:motion-safe:animate-pop",
  },
] as const;
const rise = "motion-safe:animate-rise motion-reduce:animate-fade";

function Page() {
  const [choice, setChoice] = useState<{ os: Platform; downloads: Download[] }>();
  const [busy, setBusy] = useState(false);

  async function download(event: MouseEvent<HTMLAnchorElement>, os: Platform) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const arch =
        os === platformOf(navigator.userAgent, navigator.maxTouchPoints)
          ? await architectureOf(navigator)
          : undefined;
      if (arch) {
        window.location.assign(await downloadFor(os, arch));
        return;
      }
      const downloads = await downloadsFor(os);
      if (downloads.length) setChoice({ os, downloads });
      else window.location.assign(latest);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto w-full max-w-[1148px] px-5 pb-20 text-base/tight [--indent:0px] sm:px-6 sm:pb-28 sm:[--indent:42px]">
      <header className={`ml-(--indent) w-fit pt-8 sm:pt-10 ${rise}`}>
        <img
          src={mark}
          alt=""
          width="256"
          height="256"
          className="-ml-1.5 size-16 max-w-none transition-transform duration-500 ease-out-expo hover:scale-105 hover:-rotate-6"
        />
      </header>

      <main>
        <section className="mt-7 ml-(--indent)">
          <h1
            className={`${rise} max-w-[460px] text-[22px]/[1.2] font-medium tracking-[-0.026em] [animation-delay:60ms]`}
          >
            Visual Studio Code, rebuilt in{" "}
            <span className="group/rust inline-flex items-baseline gap-[0.2em] whitespace-nowrap text-rust">
              <RustMark className="size-[0.95em] self-center transition-transform duration-700 ease-out-expo group-hover/rust:rotate-90 motion-reduce:transition-none" />
              Rust
            </span>
          </h1>
          <p
            className={`${rise} mt-2 max-w-[460px] text-lg/[1.4] tracking-[-0.014em] text-muted [animation-delay:120ms]`}
          >
            Keep your VS Code extensions, settings and shortcuts. In the{" "}
            <a href={`${repo}/releases/tag/v1.151.0.5`} className="underline underline-offset-3">
              RSCode 1.151.0.5 benchmark
            </a>
            , the editor was ready in <b className="font-medium text-fg">2.46 seconds</b> and used{" "}
            <b className="font-medium text-fg">about a fifth of VS Code's peak memory</b>.
          </p>
          <p className={`${rise} mt-8 flex flex-wrap gap-2.5 [animation-delay:180ms]`}>
            {platforms.map((platform) => (
              <DownloadAction
                key={platform.os}
                platform={platform}
                onClick={(event) => download(event, platform.os)}
              />
            ))}
          </p>
          <div aria-live="polite" className="text-sm text-muted">
            {busy ? (
              <p className="mt-3">Checking GitHub for the latest release…</p>
            ) : (
              choice && (
                <p className="mt-3 flex flex-wrap items-center gap-3">
                  {platforms.find(({ os }) => os === choice.os)?.name}
                  {choice.downloads.map(({ arch, url }) => (
                    <a key={arch} href={url} className="text-fg underline underline-offset-3">
                      {choice.os === "macos"
                        ? arch === "arm64"
                          ? "Apple Silicon"
                          : "Intel"
                        : arch === "arm64"
                          ? "ARM64"
                          : "x64"}
                    </a>
                  ))}
                </p>
              )
            )}
          </div>
          <p
            className={`${rise} mt-4 text-xs/[1.35] tracking-[0.005em] text-subtle [animation-delay:240ms]`}
          >
            <a
              href={`${repo}#install-from-the-terminal`}
              className="text-fg/70 underline-offset-3 hover:underline"
            >
              Terminal commands
            </a>{" "}
            ·{" "}
            <a href={latest} className="text-fg/70 underline-offset-3 hover:underline">
              All downloads
            </a>{" "}
            · Upstream RSCode downloads (Apache-2.0). Extensions from Open VSX.
          </p>
        </section>

        <Desktop />

        <section className="mt-[38px] ml-(--indent) max-w-[620px] space-y-[19px] tracking-[-0.012em]">
          <p>
            RSCode rebuilds VS Code 1.151.0 in Rust on GPUI. Extensions run unchanged in VS Code's
            own extension host on Bun.
          </p>
          <p>
            In the classic layout, 417 of 442 covered parts match VS Code 1:1. The port leaves out
            AI features, Microsoft services, telemetry and remote connections.
          </p>
          <p>
            The downloads and benchmarks above are for upstream RSCode. IsleCode opens with the
            Glass theme, Islands layout and IntelliJ IDEA shortcuts.{" "}
            <a href="https://islecode.dev/#download" className="underline underline-offset-3">
              Download IsleCode
            </a>{" "}
            or read the{" "}
            <a
              href="https://github.com/vientooscuro/islecode/releases/latest"
              className="underline underline-offset-3"
            >
              release notes
            </a>
            .
          </p>
          <p>
            IsleCode adds native chats with Codex and Claude Code. In releases after 1.151.0.7 they
            can query your databases: you approve each query and decide whether the rows are shared.
            Agent Workspace, new in the same releases, helps you review changes, clean up worktrees
            and check what agents may do.{" "}
            <a
              href="https://github.com/vientooscuro/islecode/blob/main/docs/agent-workspace.md"
              className="underline underline-offset-3"
            >
              Read the guide
            </a>
            .
          </p>
          <p>
            With Xcode installed, the macOS fork supports{" "}
            <a
              href="https://github.com/vientooscuro/islecode#swift-and-objective-c-on-macos"
              className="underline underline-offset-3"
            >
              Swift and Objective-C development
            </a>
            . Browse Xcode projects, edit storyboards and asset catalogs, preview SwiftUI and debug
            apps on an iOS simulator.
          </p>
          <p>
            The fork also has a visual designer for the forms of C++Builder, Qt, JavaFX, Swing, Windows
            Forms and Avalonia. It edits the form and its code on every system.
          </p>
          <p>
            Its macOS settings manage Xcode's locations, simulator platforms and App Store Connect
            API keys. You can also sign in to one or more Apple Accounts to sign device builds and to export and
            upload apps. The sign-in uses Apple's private web protocol, so Apple can break it, and a
            free personal team cannot sign with it. Editing, building and simulators need no account.
          </p>
        </section>
      </main>

      <Footer />
    </div>
  );
}

function DownloadAction({
  platform,
  onClick,
}: {
  platform: (typeof platforms)[number];
  onClick: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  return (
    <a
      href={latest}
      onClick={onClick}
      data-os={platform.os}
      aria-label={`Download for ${platform.name}`}
      className="group/download flex h-10 items-center gap-2 rounded-xl px-4 text-[15px] font-medium whitespace-nowrap ring-1 ring-fg/15 transition-[background-color,box-shadow,opacity,scale] duration-150 ease-out ring-inset hover:bg-hover hover:ring-fg/25 active:scale-[0.97] detected:order-first detected:bg-primary detected:px-[18px] detected:text-on-primary detected:ring-0 detected:hover:bg-primary detected:hover:opacity-90"
    >
      <Icon
        name={platform.icon}
        className={`size-4 transition-transform duration-150 group-active/download:scale-85 in-detected:hidden ${platform.hover}`}
      />
      <Icon
        name="download"
        className="hidden size-4 transition-transform duration-150 group-active/download:scale-85 group-hover/download:motion-safe:animate-drop in-detected:inline-block"
      />
      <span>
        <span className="hidden in-detected:inline">Download for </span>
        {platform.name}
      </span>
    </a>
  );
}
