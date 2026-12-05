"use client";

import { createContext, useContext, useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { useWorkspaceMediaQuery } from "./workspace-sheet";

const MosaicExpansion = createContext<{
  activeCard: string | null;
  setActiveCard: Dispatch<SetStateAction<string | null>>;
  previewCard: string | null;
  setPreviewCard: Dispatch<SetStateAction<string | null>>;
  layer: HTMLDivElement | null;
  mobile: boolean;
} | null>(null);
const MosaicSide = createContext(false);

export function useMosaicExpansion() {
  return useContext(MosaicExpansion);
}

export function useMosaicSide() {
  return useContext(MosaicSide);
}

export function WorkspaceMosaic({ intro, primary, side, composer, className }: {
  intro: ReactNode;
  primary: ReactNode;
  side: ReactNode;
  composer?: ReactNode;
  className?: string;
}) {
  const [activeCard, setActiveCard] = useState<string | null>(null);
  const [previewCard, setPreviewCard] = useState<string | null>(null);
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
  const mobile = useWorkspaceMediaQuery("(max-width: 1039px)");
  const frameClass = composer ? "workspace-mosaic-frame workspace-mosaic-with-composer" : "workspace-mosaic-frame";

  return <MosaicExpansion.Provider value={{ activeCard, setActiveCard, previewCard, setPreviewCard, layer, mobile }}>
    <div className={frameClass}>
      <div className="workspace-mosaic-viewport" inert={activeCard !== null}>
        <div className={className ? `workspace-mosaic ${className}` : "workspace-mosaic"}>
          <div className="workspace-mosaic-column workspace-mosaic-main">
            <div className="workspace-mosaic-intro">{intro}</div>
            {primary}
          </div>
          <div className="workspace-mosaic-column workspace-mosaic-side">
            <MosaicSide.Provider value>{side}</MosaicSide.Provider>
          </div>
          {composer && <div className="flow-dock workspace-mosaic-composer">{composer}</div>}
        </div>
      </div>
      <div className="workspace-mosaic-layer" ref={setLayer} />
    </div>
  </MosaicExpansion.Provider>;
}

export function WorkspaceStream({ children, latestKey }: { children: ReactNode; latestKey?: string }) {
  const stream = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = stream.current;
    if (!node || !latestKey) return;
    if (node.scrollHeight > node.clientHeight) {
      node.scrollTop = node.scrollHeight;
    }
  }, [latestKey]);

  return <div className="workspace-stream" ref={stream}>
    <div className="workspace-stream-content">{children}</div>
  </div>;
}
