// React 19 + Ant Design 5 兼容补丁，必须在任何 antd 组件加载前导入。
import "@ant-design/v5-patch-for-react-19";
import "antd/dist/reset.css";

import dayjs from "dayjs";
import "dayjs/locale/zh-cn";
import React from "react";
import ReactDOM from "react-dom/client";

import App from "./App";
import "./App.css";

dayjs.locale("zh-cn");

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
