import { Component, Fragment, type ErrorInfo, type ReactNode } from "react";
import { clearStartupLocation, recordStartupCrash } from "./startup-navigation";
import "./error-boundary.css";

export function sanitizeErrorSummary(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message || error.name
      : typeof error === "string"
        ? error
        : "An unexpected display error occurred.";
  const firstLine = raw.split(/\r?\n/, 1)[0] ?? "";
  const sanitized = firstLine
    .replace(/https?:\/\/[^/\s:@]+:[^@\s/]+@/gi, "https://[redacted]@")
    .replace(/(bearer\s+)[a-z0-9._~+/=-]+/gi, "$1[redacted]")
    .replace(/\b(token|api[_-]?key|secret|password|authorization)\s*([=:])\s*[^\s,;'"`]+/gi, "$1$2[redacted]")
    .replace(/\/(?:Users|home|private|var|tmp|opt|etc)\/[^\s:)'"`]+/g, "[path]")
    .trim();
  const text = sanitized || "An unexpected display error occurred.";
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

export interface ErrorBoundaryProps {
  scope?: "root" | "pane";
  paneName?: string;
  resetKey?: string | number;
  onReload?: () => void;
  onSafeStart?: () => void;
  onSwitchServer?: () => void;
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
  attempt: number;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, attempt: 0 };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return {
      error: error instanceof Error ? error : new Error(typeof error === "string" ? error : "Unexpected display error"),
    };
  }

  componentDidCatch(error: Error, _info: ErrorInfo) {
    recordStartupCrash();
    const label = this.props.scope === "root" ? "root" : this.props.paneName ?? "pane";
    console.error(`[Outpost] Caught ${label} render error: ${sanitizeErrorSummary(error)}`);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private reload = () => {
    this.setState(prev => ({ error: null, attempt: prev.attempt + 1 }));
    this.props.onReload?.();
  };

  private openSafeStart = () => {
    clearStartupLocation();
    if (typeof window !== "undefined") {
      try {
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      } catch { /* ignore history restrictions */ }
    }
    this.setState(prev => ({ error: null, attempt: prev.attempt + 1 }));
    this.props.onSafeStart?.();
  };

  private switchServer = () => {
    clearStartupLocation();
    if (typeof window !== "undefined") {
      try {
        window.location.hash = "#machines";
      } catch { /* ignore hash restrictions */ }
    }
    this.setState(prev => ({ error: null, attempt: prev.attempt + 1 }));
    this.props.onSwitchServer?.();
  };

  render() {
    const { error, attempt } = this.state;
    const { scope = "pane", paneName = "This view", children, onSafeStart, onSwitchServer } = this.props;
    if (!error) {
      return attempt > 0 ? <Fragment key={attempt}>{children}</Fragment> : children;
    }

    const summary = sanitizeErrorSummary(error);
    const isRoot = scope === "root";
    const heading = isRoot ? "Outpost hit a display error" : `${paneName} view hit a display error`;
    const detail = isRoot
      ? "Your server tasks and history are unaffected. Reload this view, open Safe Start on Home, or switch servers."
      : "Sidebar navigation and other servers remain available. Reload this pane or navigate elsewhere.";

    return (
      <div
        className={isRoot ? "error-boundary-root" : "error-boundary-pane"}
        role="alert"
        data-error-boundary={scope}
        data-pane={isRoot ? "root" : paneName.toLowerCase()}
      >
        <div className="error-boundary-card">
          {isRoot ? <h1>{heading}</h1> : <h2>{heading}</h2>}
          <p>{detail}</p>
          <pre className="error-boundary-summary" data-testid="error-boundary-summary">{summary}</pre>
          <div className="error-boundary-actions">
            <button type="button" className="primary" onClick={this.reload}>Reload View</button>
            {(isRoot || onSafeStart) && (
              <button type="button" onClick={this.openSafeStart}>Open Safe Start (Home)</button>
            )}
            {(isRoot || onSwitchServer) && (
              <button type="button" onClick={this.switchServer}>Switch Server</button>
            )}
          </div>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
