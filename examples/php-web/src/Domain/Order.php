<?php

declare(strict_types=1);

namespace App\Domain;

use Acme\Money\Money;
use App\Support\Str;

/**
 * 订单聚合根。
 */
final class Order
{
    /** @var OrderItem[] */
    private array $items = [];

    public function __construct(
        private readonly string $number,
        private OrderStatus $status = OrderStatus::Pending,
    ) {
    }

    public function number(): string
    {
        return $this->number;
    }

    /** 订单号的展示形式（前缀 + 脱敏）。 */
    public function displayNumber(): string
    {
        return sprintf('#%s-%s', Str::slug($this->number), Str::mask($this->number));
    }

    public function status(): OrderStatus
    {
        return $this->status;
    }

    public function addItem(OrderItem $item): void
    {
        $this->items[] = $item;
    }

    /**
     * @return OrderItem[]
     */
    public function items(): array
    {
        return $this->items;
    }

    public function total(): Money
    {
        $total = Money::zero('CNY');
        foreach ($this->items as $item) {
            $total = $total->add($item->subtotal());
        }

        return $total;
    }

    public function markPaid(): void
    {
        $this->transferTo(OrderStatus::Paid);
    }

    public function ship(): void
    {
        $this->transferTo(OrderStatus::Shipped);
    }

    public function cancel(): void
    {
        $this->transferTo(OrderStatus::Cancelled);
    }

    private function transferTo(OrderStatus $target): void
    {
        if (!$this->status->canTransferTo($target)) {
            throw new OrderTransitionException(sprintf('order %s cannot go from %s to %s', $this->number, $this->status->label(), $target->label()));
        }

        $this->status = $target;
    }
}
