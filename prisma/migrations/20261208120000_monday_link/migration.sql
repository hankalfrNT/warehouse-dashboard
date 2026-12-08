-- Monday.com sync: one row per local record mirrored to a Monday item.
CREATE TABLE "MondayLink" (
    "id" TEXT NOT NULL,
    "locationId" TEXT NOT NULL DEFAULT '',
    "kind" TEXT NOT NULL,
    "localId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "remoteUpdatedAt" TIMESTAMP(3),
    "localUpdatedAt" TIMESTAMP(3),
    "hash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MondayLink_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MondayLink_locationId_kind_localId_key" ON "MondayLink"("locationId", "kind", "localId");
CREATE UNIQUE INDEX "MondayLink_locationId_kind_itemId_key" ON "MondayLink"("locationId", "kind", "itemId");

ALTER TABLE "MondayLink" ADD CONSTRAINT "MondayLink_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE CASCADE ON UPDATE CASCADE;
