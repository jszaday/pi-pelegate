import test from "node:test";
import { open } from "../store/mailbox.ts";
test("tests are exempt from layer rules", () => void open);
