export class SaveFailure extends Error {
   override readonly name = "SaveFailure";
}

/** A save that never started, because capture had nothing to save from yet. */
export class SaveRefused extends Error {
   override readonly name = "SaveRefused";
}
