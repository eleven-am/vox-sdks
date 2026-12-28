// Command fake_check runs one public API call against a local test service.
package main

import (
	"context"
	"fmt"
	"net"
	"time"

	vox "github.com/eleven-am/vox-sdks/go/vox"
	"github.com/eleven-am/vox-sdks/go/vox/pb"
	"google.golang.org/grpc"
)

func health(_ any, s grpc.ServerStream) error {
	if err := s.RecvMsg(&pb.HealthRequest{}); err != nil {
		return err
	}
	return s.SendMsg(&pb.HealthResponse{Status: "ok"})
}

func main() {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	server := grpc.NewServer(grpc.UnknownServiceHandler(health))
	go server.Serve(l)
	defer server.Stop()
	client, err := vox.NewClient("http://"+l.Addr().String(), nil)
	if err != nil {
		panic(err)
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	response, err := client.Health(ctx)
	if err != nil || response.GetStatus() != "ok" {
		panic(fmt.Sprintf("health: got %v %v want ok", response, err))
	}
	fmt.Println("Local Vox health passed")
}
