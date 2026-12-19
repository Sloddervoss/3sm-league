import { servePitReceipt } from "../_shared/pitReceipt.ts";
import { parsePitVisit } from "./parse.ts";

servePitReceipt("visit", parsePitVisit);
