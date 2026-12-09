/** F11 (#892): footer model segment, tinted by the provider identity color. */
import { Text } from "ink";
import type { ReactElement } from "react";
import { footerModel } from "./footer";

export interface FooterModelProps {
  model: string;
  tint?: (key: string) => string;
}

export function FooterModel({ model, tint }: FooterModelProps): ReactElement {
  return <Text color={tint?.(model)}>{footerModel(model)}</Text>;
}
