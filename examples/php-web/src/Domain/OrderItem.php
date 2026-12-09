<?php

declare(strict_types=1);

namespace App\Domain;

use Acme\Money\Money;

/**
 * 订单行。
 */
final class OrderItem
{
    public function __construct(
        private readonly string $sku,
        private readonly int $quantity,
        private readonly Money $price,
    ) {
    }

    public function sku(): string
    {
        return $this->sku;
    }

    public function quantity(): int
    {
        return $this->quantity;
    }

    public function price(): Money
    {
        return $this->price;
    }

    public function subtotal(): Money
    {
        return $this->price->multiply($this->quantity);
    }
}
