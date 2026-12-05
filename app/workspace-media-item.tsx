import type { ReactNode } from "react";

export default function WorkspaceMediaItem({ artwork, overlay, children, scale = "featured", ratio = "square" }: {
  artwork: ReactNode;
  overlay?: ReactNode;
  children: ReactNode;
  scale?: "featured" | "compact";
  ratio?: "square" | "poster";
}) {
  return <div className="workspace-media-item" data-scale={scale} data-ratio={ratio}>
    <div className="workspace-media-layout">
      <div className="workspace-media-art">
        <div className="workspace-media-image">{artwork}</div>
        {overlay && <div className="workspace-media-overlay">{overlay}</div>}
      </div>
      <div className="workspace-media-body">{children}</div>
    </div>
  </div>;
}
