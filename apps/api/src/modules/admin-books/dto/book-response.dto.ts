import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class BookRefDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;
}

export class BookTaxonomyRefDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty()
  slug!: string;
}

export class BookSummaryDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  slug!: string;

  @ApiProperty()
  title!: string;

  @ApiProperty({ example: 'DRAFT' })
  status!: string;

  @ApiProperty()
  sourceLanguageId!: string;

  @ApiProperty()
  readingLanguageId!: string;

  @ApiProperty({ nullable: true, type: String })
  publisherId!: string | null;

  @ApiProperty()
  revision!: number;

  @ApiProperty({ nullable: true, type: String })
  publishedAt!: string | null;

  @ApiProperty()
  createdAt!: string;

  @ApiProperty()
  updatedAt!: string;
}

export class BookDetailDto extends BookSummaryDto {
  @ApiProperty({ nullable: true, type: String })
  originalTitle!: string | null;

  @ApiProperty({ nullable: true, type: String })
  subtitle!: string | null;

  @ApiProperty()
  description!: string;

  @ApiProperty({ nullable: true, type: String })
  originalPublicationDate!: string | null;

  @ApiProperty({ nullable: true, type: String })
  currentVersionId!: string | null;

  @ApiProperty({ type: [BookRefDto] })
  authors!: BookRefDto[];

  @ApiProperty({ type: [BookRefDto] })
  translators!: BookRefDto[];

  @ApiProperty({ type: [BookTaxonomyRefDto] })
  genres!: BookTaxonomyRefDto[];

  @ApiProperty({ type: [BookTaxonomyRefDto] })
  themes!: BookTaxonomyRefDto[];

  @ApiProperty({ type: [BookTaxonomyRefDto] })
  moods!: BookTaxonomyRefDto[];
}

export class BookPageDto {
  @ApiProperty()
  number!: number;

  @ApiProperty()
  limit!: number;

  @ApiProperty()
  total!: number;

  @ApiProperty()
  hasNext!: boolean;
}

export class BookListResponseDto {
  @ApiProperty({ type: [BookSummaryDto] })
  data!: BookSummaryDto[];

  @ApiProperty({ type: BookPageDto })
  page!: BookPageDto;
}

export class CreateBookResponseDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  slug!: string;

  @ApiProperty({ example: 'DRAFT' })
  status!: string;

  @ApiPropertyOptional()
  revision?: number;
}
