import { Component, type ReactNode } from "react";

/**
 * Keeps one page's failure on that page: the rail, top bar and footer stay, and the reader gets the error and a way
 * back instead of a blank window. Keyed by route in App, so moving to another page clears it.
 */
export class PageBoundary extends Component<{ children: ReactNode }, { error?: Error }> {
  override state: { error?: Error } = {};

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override componentDidCatch(error: Error) {
    console.error("Page failed to render", error);
  }

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <main className="page">
        <div className="sheet">
          <div className="error" role="alert">
            <b>This page could not be shown.</b> {error.message}
          </div>
          <p className="page-fail">
            The portal may be newer than the API it is talking to. <a href="#/overview">Back to the Overview</a> or{" "}
            <button type="button" className="link-btn" onClick={() => location.reload()}>
              reload the page
            </button>
            .
          </p>
        </div>
      </main>
    );
  }
}
