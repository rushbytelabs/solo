import { Component, type ErrorInfo, type ReactNode } from "react";
import { APP_VERSION } from "../../../shared/protocol";
import { IconRefresh, LogoMark } from "./icons";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * Last line of defence: a render error anywhere in the interface shows a
 * recovery screen instead of a blank page. Reload re-fetches state from the
 * local service; the conversation is persisted server-side, so nothing is lost.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("SOLO interface error:", error, info.componentStack);
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="crash" role="alert">
        <div className="crash-mark">
          <LogoMark size={42} />
        </div>
        <h1 className="crash-title">Something went wrong in the interface</h1>
        <p className="crash-sub">
          The agent and your chats are safe — they keep running in SOLO&apos;s local service. Reload to pick up where
          you left off.
        </p>
        <pre className="crash-detail">{error.message || String(error)}</pre>
        <div className="crash-actions">
          <button type="button" className="crash-btn crash-btn-primary" onClick={() => window.location.reload()}>
            <IconRefresh size={13} />
            Reload SOLO
          </button>
          <button
            type="button"
            className="crash-btn"
            onClick={() => {
              this.setState({ error: null });
            }}
          >
            Try again
          </button>
        </div>
        <p className="crash-version">SOLO v{APP_VERSION}</p>
      </div>
    );
  }
}
