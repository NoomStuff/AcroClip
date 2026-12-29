import React from "react";
import { App } from "./App";
import { mountPage } from "./page";
import "./styles.css";

mountPage().render(
   <React.StrictMode>
      <App />
   </React.StrictMode>
);
