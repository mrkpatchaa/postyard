import { NavLink } from "react-router-dom";
import { cn } from "@/lib/utils";

const TABS = [
  { to: "/templates", label: "Email templates" },
  { to: "/templates/saved-replies", label: "Saved replies" },
];

/** The two pages behind the Templates menu entry. */
export default function TemplateTabs() {
  return TABS.map((tab) => (
    <NavLink
      key={tab.to}
      to={tab.to}
      end
      className={({ isActive }) => cn(isActive && "on")}
    >
      {tab.label}
    </NavLink>
  ));
}
