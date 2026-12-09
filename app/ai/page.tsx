import { redirect } from "next/navigation";
import { getSessionUser } from "@/app/lib/auth/session";
import Chat from "./chat";
import "./chat.css";

export default async function AiPage() {
  if (!await getSessionUser()) redirect("/login");
  return <Chat />;
}
