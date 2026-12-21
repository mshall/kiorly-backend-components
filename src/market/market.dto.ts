import { DEFAULT_MARKET } from './market-registry';
import { ApiProperty } from '@nestjs/swagger';

export class MarketDto {
  @ApiProperty({ example: DEFAULT_MARKET }) code!: string;
  @ApiProperty() live!: boolean;
  @ApiProperty({ example: 'market.eg.live' }) flag!: string;
  @ApiProperty({ type: Object, required: false, description: 'The one availability decision (state, bookingOpen, notice, cta, indexable); every channel reads this next to the gate state' }) availability?: Record<string, unknown>;
  @ApiProperty({ description: 'LIVE or the reason it is not (AWAITING_GATE, OFF_GLOBAL, ...)' }) state!: string;
}
