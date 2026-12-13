import { render } from "@solidjs/web";
import { installExternalLinkOpener } from "./host/external-links";
import { installProjectFolderChooser } from "./host/folder";
import { ClientRouter } from "./router";
import "./styles.css";

installProjectFolderChooser();
installExternalLinkOpener();
render(() => <ClientRouter />, document.getElementById("root")!);
