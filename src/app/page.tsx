import { redirect } from "next/navigation";

// The site opens on the product cards section.
export default function HomePage() {
  redirect("/catalog");
}
