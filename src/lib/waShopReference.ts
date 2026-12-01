export function waShopReference(message: string | null | undefined): string | undefined {
  return message?.match(/^Rejea ya duka:[ \t]*(MLK-[A-F0-9]{8})[ \t]*\r?$/im)?.[1].toUpperCase()
}
