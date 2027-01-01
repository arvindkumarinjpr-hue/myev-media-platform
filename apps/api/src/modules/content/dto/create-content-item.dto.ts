import { IsIn, IsObject, IsOptional, IsString, IsUUID, MaxLength, MinLength } from "class-validator";
import { SUPPORTED_CONTENT_TYPES } from "../content-permission.resolver";

export class CreateContentItemDto {
  // Rejecting SHORT/REEL/NEWSLETTER here, at the DTO layer, gives a clean
  // 400 before authorization or body validation ever run — see
  // ContentPermissionResolver's model comment. SOCIAL_POST is a supported
  // (listable) type, so it passes this check, but ContentItemsService
  // .create() refuses it with 409 CONTENT_ITEM_TYPE_VIA_PIPELINE: social
  // posts are created only by the Social Media pipeline.
  @IsIn(SUPPORTED_CONTENT_TYPES)
  contentType!: (typeof SUPPORTED_CONTENT_TYPES)[number];

  @IsString()
  @MinLength(1)
  @MaxLength(300)
  title!: string;

  @IsOptional()
  @IsUUID()
  projectId?: string;

  // Opaque JSONB — ContentBodyValidator is the single source of truth for
  // shape/size/depth/binary-content rules, not this DTO.
  @IsObject()
  body!: Record<string, unknown>;
}
