"use client";

import { Component, type ErrorInfo, type ReactNode } from "react";

export interface ErrorBoundaryProps {
  children: ReactNode;
  title?: string;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

/**
 * Keeps a rendering or audio-wiring failure contained to the studio surface with a
 * recoverable fallback. Async decode/MIDI/import failures are handled inline by the pages;
 * this boundary catches unexpected render errors.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false, message: "" };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : "An unexpected error interrupted this view.",
    };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    if (typeof console !== "undefined") {
      console.error("[velokit] error boundary caught a render failure", error, info.componentStack);
    }
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, message: "" });
    this.props.onReset?.();
  };

  override render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    return (
      <div className="error-boundary" role="alert">
        <span className="eyebrow">Recovered view</span>
        <h2>{this.props.title ?? "That panel hit a sour note."}</h2>
        <p>
          VeloKit caught an unexpected error instead of blanking the page. Your saved charts,
          offsets and MIDI maps are untouched.
        </p>
        <pre>{this.state.message}</pre>
        <div className="control-row">
          <button type="button" className="btn btn-primary" onClick={this.handleReset}>
            Try this view again
          </button>
          <button
            type="button"
            className="btn btn-chip"
            onClick={() => {
              window.location.reload();
            }}
          >
            Reload page
          </button>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
