import { servePitReceipt } from "../_shared/pitReceipt.ts";
import { parsePitFact } from "./parse.ts";

servePitReceipt("fact", parsePitFact);
