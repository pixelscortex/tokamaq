import { render } from "@solidjs/web";
import { installProjectFolderChooser } from "./host/folder";
import { ClientRouter } from "./router";
import "./styles.css";

installProjectFolderChooser();
render(() => <ClientRouter />, document.getElementById("root")!);
