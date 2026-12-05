import Workspace from "../workspace";

// Keep the workspace mounted as the user navigates between sections.
export default function WorkspaceLayout({ children }: { children: React.ReactNode }) {
  return <>{children}<Workspace /></>;
}
