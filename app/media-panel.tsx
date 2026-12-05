"use client";

import { Search } from "lucide-react";
import { useState, type FormEvent } from "react";
import { can, type Access } from "@/lib/access";
import { BRAND } from "@/lib/branding";
import { isActive, type CreateJob } from "@/lib/jobs";
import type { Job } from "@/lib/supabase";
import { MEDIA_VIEWS } from "@/lib/workspace-navigation";
import CinemaDashboard from "./cinema-dashboard";
import { useI18n } from "./i18n-provider";
import LibraryPanel from "./library-panel";
import { WorkspaceComposer, WorkspaceFlow, WorkspaceWelcome } from "./workspace-ui";

export default function MediaPanel({ visible, view, searchJob, jobs, userId, busy, createJob, access, onSearch }: {
  visible: boolean;
  view: keyof typeof MEDIA_VIEWS;
  searchJob?: Job;
  jobs: Job[];
  userId: string;
  busy: boolean;
  createJob: CreateJob;
  access: Access;
  onSearch: (id: string) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const pending = isActive(searchJob);

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = query.trim();
    if (!value || value.length > 100 || pending || busy) return;
    const job = await createJob("search_media", { query: value });
    if (job) onSearch(job.id);
  }

  if (!visible) return null;

  if (view === "library") return <LibraryPanel key={JSON.stringify(access.permissions)} userId={userId} busy={busy} createJob={createJob} access={access} />;

  const dock = <WorkspaceComposer onSubmit={search} label={t.cinema.searchLabel} icon={Search}
    action={pending ? t.cinema.searching : t.cinema.searchAction} disabled={busy || pending || !query.trim()} field={{
      id: "query", type: "search", value: query, onChange: (event) => setQuery(event.target.value),
      placeholder: t.cinema.searchPlaceholder, maxLength: 100, required: true,
    }} />;

  return <WorkspaceFlow id="media-title" title={t.cinema.exploreTitle}>
    <CinemaDashboard
      intro={<WorkspaceWelcome symbol="cinema" title={BRAND.mediaWelcome} description={t.cinema.welcomeDescription} />}
      composer={dock}
      searchJob={searchJob}
      jobs={jobs}
      busy={busy}
      createJob={createJob}
      canRequest={can(access, "seerr", "request")}
      canDownloads={can(access, "qbittorrent", "read")}
    />
  </WorkspaceFlow>;
}
