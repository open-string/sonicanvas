// SPDX-License-Identifier: MIT
#include <sonicanvas/pcm_ring.hpp>
#include <sonicanvas/async_recorder.hpp>
#include <array>
#include <chrono>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <thread>
using namespace sonicanvas;
static void require(bool v,const char* message) { if(!v)throw std::runtime_error(message); }
int main() {
    const auto dir=std::filesystem::temp_directory_path()/("sc-queue-"+std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    try {
        PcmRing ring(2,97);constexpr size_t frames=100000;
        std::thread producer([&] {
            for(size_t i=0;i<frames;++i) { const float sample[]={static_cast<float>(i),-static_cast<float>(i)};while(!ring.push(sample,1))std::this_thread::yield(); }
        });
        bool intact=true;
        for(size_t i=0;i<frames;++i) {
            float sample[2];while(ring.pop(sample,1,false)==0)std::this_thread::yield();
            intact &= sample[0]==static_cast<float>(i) && sample[1]==-static_cast<float>(i);
        }
        producer.join();require(intact,"concurrent PCM sequence/channel corruption");require(ring.available()==0,"queue must drain");
        std::array<float,196> buffer{};buffer.fill(1);
        require(!ring.push(buffer.data(),98),"oversized packet must fail without writing");
        require(ring.push(nullptr,97),"silent full packet");require(!ring.push(buffer.data(),1),"overflow must preserve unread samples");
        require(ring.pop(buffer.data(),98)==97,"pop only available frames");for(float x:buffer)require(x==0,"silent and underflow frames must be zero");
        std::filesystem::create_directory(dir);
        {
            AsyncRecorder writer(dir/"six.wav",6);
            std::array<float,480*6> samples{};
            for(size_t i=0;i<samples.size();++i)samples[i]=static_cast<float>(i%6)/10;
            for(int i=0;i<20;++i)writer.push(samples.data(),480);
            writer.finish();require(writer.error().empty() && writer.frames()==9600,"multichannel async writer lost frames");
            std::ifstream f(dir/"six.wav",std::ios::binary);std::array<unsigned char,44> h{};f.read(reinterpret_cast<char*>(h.data()),44);
            require(h[22]==6 && h[32]==12 && std::filesystem::file_size(dir/"six.wav")==44+9600*12,"multichannel WAV header/length");
        }
        {
            AsyncRecorder writer(dir/"overflow.wav",2,1);
            writer.push(nullptr,2);writer.finish();
            require(writer.failed() && !writer.error().empty(),"overflow must be reported");
            require(std::filesystem::file_size(dir/"overflow.wav")==44,"overflow must leave a valid empty WAV");
        }
        std::filesystem::remove_all(dir);std::cout<<"PASS PCM queue: 100000 concurrent frames, channel integrity, overflow, zero fill, multichannel recording\n";
    } catch(const std::exception& e) { std::cerr<<e.what()<<" at "<<dir<<'\n';return 1; }
}
