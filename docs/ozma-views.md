# UserView presentation

A UserView is drawn by `app/src/workbench/ozma`. This file maps the presentation attributes of OzmaCRM's web client to that code: read it before you change a color, a chip, a row or a column. Decisions are in `port/notes.md`, "UserView colors".

## Where a color comes from

1. `port/extensions/ozma/driver.js::follow` picks the instance's theme for a light or a dark editor and names it in the `X-OzmaDB-Theme` header. `current_theme()` in FunQL answers with that name, and many views choose their variants by it. `port/extensions/ozma/driver.js::colors` reads the variants of both themes once per connection.
2. `app/src/workbench/ozma/colors.rs::Theme` keeps them. A name is looked up there, then among the web client's built-in variants.
3. `app/src/workbench/ozma/colors.rs::finish` fits a cell, row or card to the surface, `app/src/workbench/ozma/colors.rs::chip` an option, status, badge or button. Both keep text at 4.5:1 or better.
4. `app/src/workbench/ozma/colors.rs::ozma_resolved` keeps the palette and one result per distinct attribute value. A cell only looks its attributes up.

An attribute is taken from the cell, then the column, the row and the view (`app/src/workbench/ozma/model.rs::attr`). A null hides the levels behind it, as in the web client. A variant wins over a color.

**Use Ozma Web Colors** in View Options takes surfaces, lines, links and accents from the same theme and draws attribute colors as they are. Without it the editor theme gives the surfaces, and an attribute gives its hue. High contrast themes ignore both. The choice is global and lives under the profile key of `app/src/workbench/ozma/colors.rs::ozma_web_colors`.

## Attributes

| Attribute | Level | Values | Drawn by |
|---|---|---|---|
| `cell_variant` | cell to view | variant name, or an object with `background`, `foreground`, `border`, `font_weight`, `font_style`, `text_decoration` | `app/src/workbench/ozma/colors.rs::ozma_cell_tint` |
| `cell_color` | cell to view | CSS color, else a variant name | `app/src/workbench/ozma/colors.rs::ozma_cell_tint` |
| `background_color`, `background` | cell to view, tables only | as `cell_color`, or an object | `app/src/workbench/ozma/colors.rs::ozma_cell_tint` |
| `row_variant`, `row_color` | row, view | IsleCode's own, under the cell colors | `app/src/workbench/ozma/colors.rs::ozma_row_tint` |
| `option_variant` | cell to view, or a mapping by value | as `cell_variant` | `app/src/workbench/ozma/colors.rs::ozma_chip` |
| `status_tone`, `status_dot` | cell to view | `success`, `teal`, `warning`, `danger`, `info`, `purple`, `violet`, `clay`, `neutral`; `false` hides the dot | `app/src/workbench/ozma/colors.rs::ozma_chip` |
| `variant` of a button or a menu badge | the button | as `cell_variant`; `outline-` names draw an outline | `app/src/workbench/ozma/buttons/render.rs`, `app/src/workbench/ozma/special/menu.rs` |
| `kanban_variant`, `background_color` | board | variant; CSS color | `app/src/workbench/ozma/board/render.rs::board_tint` |
| `card_variant`, `card_color` | row, view | variant; CSS color | `app/src/workbench/ozma/board/render.rs::board_tint` |
| `icon` | cell to view | emoji, Material name or codicon | `app/src/workbench/ozma/widgets.rs::icon_name` |
| `number_format` | cell to view | `ru`, `en`; `auto` follows the instance's language, else the region of the OS, as dates do | `app/src/workbench/ozma/model/region.rs::Region` |
| `text_align` | column, view | `left`, `center`, `right`; numbers go right | `app/src/workbench/ozma/table.rs::column_align` |
| `vertical_alignment`, `vertical_padding`, `row_height`, `min_row_height` | row, view | `top`, `center`, `bottom`; pixels | `app/src/workbench/ozma/table.rs::ozma_table_line` |
| `column_width`, `column_fit_content`, `editorial_column_widths` | column, view | pixels; `true`; pixels by column name | `app/src/workbench/ozma/table.rs::declared_width`, `app/src/workbench/ozma/table/fit.rs` |
| `fixed`, `editorial_required_columns` | column, view | `true`; column names | `app/src/workbench/ozma/table/columns.rs::fixed` |
| `caption_lines`, `caption_lines_number` | column; view | number of lines | `app/src/workbench/ozma/table.rs::ozma_table_cell` |
| `footer_sum`, `footer_count`, `fraction_digits`, `number_sign` | column, view | the footer uses the format of its column | `app/src/workbench/ozma/table.rs::Total` |
| `editorial_amount_sign`, `editorial_direction_columns` | cell to view; view | `positive`, `negative`; column names | `app/src/workbench/ozma/widgets.rs::ozma_value` |
| `editorial_column_styles`, `editorial_compact_boolean_columns`, `editorial_plain_cells`, `editorial_wrap_cells` | view, or cell to view | `muted` by column name; column names; `true` | `app/src/workbench/ozma/widgets.rs::ozma_value` |
| `sub_block_colors` | view | CSS color by block and section | `app/src/workbench/ozma/form/geometry.rs`, `app/src/workbench/ozma/palette.rs::section_fill` |

`okVariant` and `cancelVariant` of a confirmation color the buttons of the workbench's dialog (`app/src/workbench/ozma/colors.rs::ozma_tint_dialog`). An empty cell of a required field takes the variant `required-empty` of the instance, else `warning`, over any other color.

## Tables

- A column without a width of its own takes free width in proportion, up to twice its default (`app/src/workbench/ozma/table/fit.rs::share`). A chip or a label that does not fit is served first (`app/src/workbench/ozma/table/fit.rs::sample_labels`). Numbers, dates, switches and every declared or dragged width stay.
- Digits have one width (`app/src/workbench/ozma/table.rs::tabular`). A cut text shows in full on hover, and Alt+Enter opens it.
- Sizes, corners and type come from `app/src/workbench/ozma/design.rs`.
