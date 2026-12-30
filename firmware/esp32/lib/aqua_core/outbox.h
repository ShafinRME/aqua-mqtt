// Readings waiting to be delivered. A reading leaves only after the broker confirms it.
// No Arduino code here, so it can be tested on a normal computer.
#pragma once
#include <cstddef>
#include <cstdint>

#include "aqua_core.h"

namespace aqua {

struct Sample {
  uint32_t seq;
  int64_t epochMs;
  Reading reading;
};

template <size_t Capacity>
class Outbox {
 public:
  // When full, the oldest reading makes room: recent water data matters most.
  void push(const Sample& sample) {
    if (count_ == Capacity) {
      removeOldest();
      dropped_++;
    }
    items_[(head_ + count_) % Capacity] = sample;
    count_++;
  }

  // The next reading to send, or nullptr. One is sent at a time, so order is kept.
  // An unconfirmed reading is offered again after `timeoutMs`.
  const Sample* next(uint32_t nowMs, uint32_t timeoutMs) const {
    if (count_ == 0) return nullptr;
    // Unsigned subtraction stays correct when millis() wraps to 0 after 49 days.
    if (inFlight_ && nowMs - sentAtMs_ < timeoutMs) return nullptr;
    return &items_[head_];
  }

  void markSent(int messageId, uint32_t nowMs) {
    if (count_ == 0) return;
    inFlight_ = true;
    messageId_ = messageId;
    sentAtMs_ = nowMs;
  }

  // Ignores confirmations for anything except the reading being sent.
  bool confirm(int messageId) {
    if (!inFlight_ || messageId != messageId_) return false;
    removeOldest();
    return true;
  }

  // The connection was lost, so send the current reading again after reconnecting.
  // The backend can recognise a repeat by its bootId and seq.
  void connectionLost() { inFlight_ = false; }

  size_t size() const { return count_; }
  uint32_t dropped() const { return dropped_; }

 private:
  void removeOldest() {
    head_ = (head_ + 1) % Capacity;
    count_--;
    inFlight_ = false;  // only the oldest is ever in flight
  }

  Sample items_[Capacity];
  size_t head_ = 0;
  size_t count_ = 0;
  uint32_t dropped_ = 0;
  uint32_t sentAtMs_ = 0;
  int messageId_ = 0;
  bool inFlight_ = false;
};

}  // namespace aqua
