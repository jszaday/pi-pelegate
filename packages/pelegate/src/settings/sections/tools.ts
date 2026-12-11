import { section, str } from "../fields.ts";

export const toolsSection = section({
  namePrefix: str({
    default: "",
    description:
      "Prefix added to every pelegate tool name, to avoid collisions with other extensions. Never project-overridable.",
  }),
});
