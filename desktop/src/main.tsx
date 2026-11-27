import { createRoot } from "react-dom/client";
import App from "./Environments";
import ErrorBoundary from "./ErrorBoundary";
import { initializeAppearance } from "./appearance";
import "./styles.css";
import "./studio.css";
import "./composer.css";
import "./focus.css";
import "./composer-refinement.css";
import "./icon-refinement.css";
import "./neutral-theme.css";
import "./message-queue.css";
import "./page-consistency.css";
import "./dialog-consistency.css";
import "./anchor-menu/anchor-menu.css";

const root = document.getElementById("root")!;
if (window.location.hash === "#a2ui") {
  void import("./a2ui/preview").then(({ mountA2uiPreview }) => mountA2uiPreview(root));
} else {
  initializeAppearance();
  createRoot(root).render(
    <ErrorBoundary scope="root">
      <App />
    </ErrorBoundary>,
  );
}
