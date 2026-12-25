/** What the library tells people when a file or folder isn't how it left it, so every action words it the same way. */
export const libraryMessages = {
   locked: "Changes are off while collection info is damaged. Your videos still play.",
   clipChanged: "This clip moved or changed. Try again in a moment.",
   shareableChanged: "A shareable moved or changed. Try again in a moment.",
   folderChanged: "This folder's contents changed. Check what's in it, then try again.",
   originalMissing: "The original video is gone, so this clip can't be edited. Its shareables still play.",
   clipGone: "This clip isn't in the collection anymore.",
   tagGone: "That tag was deleted.",
   outside: "That folder is outside your collection.",
   videoOutside: "That video is outside your collection.",
   nameTaken: "Something with that name already exists there. Choose another name.",
   shareablesPending: "Shareables are still being made. Wait for them or cancel them first.",
   shareablePending: "A shareable of this clip is still being made. Wait for it or cancel it first.",
   missing: "The collection folder is missing. Reconnect its drive, or choose another folder in Settings.",
   notStored: "Couldn't store tags and other clip info. Check that the collection's drive has free space and isn't read-only.",
   collectionChanged: "The collection folder changed before this finished. Try again.",
} as const;
