"use client";

import { Button as AntButton, type ButtonProps as AntButtonProps } from "antd";
import type { ButtonProps } from "@/components/ui/button";

export function Button({ variant, size, type, ...props }: Omit<AntButtonProps, "type" | "size" | "variant"> & Pick<ButtonProps, "type" | "size" | "variant">) {
  return (
    <AntButton
      {...props}
      htmlType={type}
      autoInsertSpace={false}
      classNames={{ content: "text-inherit" }}
      type={variant === "ghost" ? "text" : variant === "outline" || variant === "secondary" ? "default" : "primary"}
      danger={variant === "danger"}
      size={size === "sm" ? "small" : size === "lg" ? "large" : "middle"}
      shape={size === "icon" ? "circle" : "default"}
    />
  );
}
