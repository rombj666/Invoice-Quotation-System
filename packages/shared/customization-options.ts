export const customizationOptions = {
  cart: { label: "Coffee cart logo", field: "cart" },
  sleeve: { label: "Cup sleeves", field: "sleeve" },
  sticker: { label: "Cup stickers", field: "sticker" },
  foamBoard: { label: "Foam board stand", field: "foamBoard" },
  menu: { label: "Custom menu (A4)", field: "customMenu" },
  latte: { label: "Latte art / print pen", field: "latteArt" }
} as const;

export type CustomizationOption = keyof typeof customizationOptions;

type CustomizationFeatures = {
  selectedOptions?: readonly string[];
  packageSnapshot?: { perks?: readonly { name: string }[] };
  selectedAddons?: readonly { name: string }[];
  cartStyle?: string;
  hasCupSleeves?: boolean;
  hasCupStickers?: boolean;
};

export function getCustomizationOptions(quotation: CustomizationFeatures): CustomizationOption[] {
  const features = [...(quotation.packageSnapshot?.perks ?? []), ...(quotation.selectedAddons ?? [])]
    .map(({ name }) => name.trim().toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " "));
  const includes = (...names: string[]) => features.some((feature) => names.some((name) => feature.includes(name)));
  const options: CustomizationOption[] = [];
  if ((quotation.cartStyle && quotation.cartStyle !== "NO_CART") || includes("coffee cart", "branded cart", "display cart")) options.push("cart");
  if (quotation.hasCupSleeves || quotation.selectedOptions?.includes("CUP_SLEEVES") || includes("cup sleeve")) options.push("sleeve");
  if (quotation.hasCupStickers || includes("cup sticker")) options.push("sticker");
  if (quotation.selectedOptions?.includes("FOAM_BOARD_STAND") || includes("foam board stand")) options.push("foamBoard");
  if (includes("custom menu")) options.push("menu");
  if (quotation.selectedOptions?.includes("LATTE_ART") || includes("latte art", "print pen", "special print")) options.push("latte");
  return options;
}
