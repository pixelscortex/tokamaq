import { render } from "@solidjs/web";
import { installDevtoolsBridge } from "./devtools/bridge";
import { installExternalLinkOpener } from "./host/external-links";
import { installProjectFolderChooser } from "./host/folder";
import { ClientRouter } from "./router";
import "./styles.css";

installDevtoolsBridge();
installProjectFolderChooser();
installExternalLinkOpener();
render(() => <ClientRouter />, document.getElementById("root")!);

window.addEventListener("drop", (event) => {
  if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
});
