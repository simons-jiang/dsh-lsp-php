<?php

declare(strict_types=1);

namespace Acme\Money;

/**
 * 不可变金额：内部以「分」存储。
 */
final class Money implements \JsonSerializable
{
    private function __construct(
        private readonly int $cents,
        private readonly string $currency = 'CNY',
    ) {
    }

    public static function of(int $cents, string $currency = 'CNY'): self
    {
        return new self($cents, $currency);
    }

    public static function zero(string $currency = 'CNY'): self
    {
        return new self(0, $currency);
    }

    public function cents(): int
    {
        return $this->cents;
    }

    public function currency(): string
    {
        return $this->currency;
    }

    public function add(self $other): self
    {
        if ($other->currency !== $this->currency) {
            throw new \InvalidArgumentException('currency mismatch');
        }

        return new self($this->cents + $other->cents, $this->currency);
    }

    public function multiply(int $times): self
    {
        return new self($this->cents * $times, $this->currency);
    }

    public function format(): string
    {
        return $this->currency . ' ' . number_format($this->cents / 100, 2);
    }

    public function jsonSerialize(): array
    {
        return ['cents' => $this->cents, 'currency' => $this->currency];
    }
}
