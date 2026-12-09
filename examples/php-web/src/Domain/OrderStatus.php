<?php

declare(strict_types=1);

namespace App\Domain;

/**
 * 订单状态：带方法和常量的枚举。
 */
enum OrderStatus: string
{
    case Pending = 'pending';
    case Paid = 'paid';
    case Shipped = 'shipped';
    case Cancelled = 'cancelled';

    public const DEFAULT = self::Pending;

    /**
     * 状态的中文名。
     */
    public function label(): string
    {
        return match ($this) {
            self::Pending => '待支付',
            self::Paid => '已支付',
            self::Shipped => '已发货',
            self::Cancelled => '已取消',
        };
    }

    /**
     * 是否还能取消。
     */
    public function cancellable(): bool
    {
        return $this === self::Pending;
    }

    /**
     * 状态可否从当前状态流转到目标状态。
     */
    public function canTransferTo(self $target): bool
    {
        return match ($this) {
            self::Pending => $target === self::Paid || $target === self::Cancelled,
            self::Paid => $target === self::Shipped,
            default => false,
        };
    }
}
